import { TrafficClassifier, ClassificationResult, CLASSIFIER_VERSION } from '@trafficpulse/classifier';
import { dispatchEventWithRetry, pickVisitorHeaders, pickUtmSource } from './dispatch';

export interface ExpressRequestLike {
  path?: string;
  url?: string;
  originalUrl?: string;
  method?: string;
  headers?: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string };
  trafficPulse?: ClassificationResult;
}

export interface ExpressResponseLike {
  setHeader?: (name: string, value: string) => void;
}

export interface ExpressMiddlewareOptions {
  siteId: string;
  apiKey?: string;
  apiHost?: string;
  ignoredPaths?: string[];
  /**
   * Trust X-Forwarded-For for the visitor IP address.
   * Enable this only behind a proxy that appends or overwrites the header.
   * Default is false so the socket address is used.
   */
  trustForwardedFor?: boolean;
  /**
   * Forward tp-* edge fingerprint headers set by a CDN rule (docs/EDGE.md).
   * Default is false so untrusted clients cannot spoof edge fingerprints.
   */
  trustEdgeHeaders?: boolean;
  timeoutMs?: number;
  maxRetries?: number;
  onClassified?: (req: ExpressRequestLike, res: ExpressResponseLike, classification: ClassificationResult) => boolean | void;
}

/**
 * Create Express.js middleware for TrafficPulse.
 * Runs non-blocking and fails open on errors.
 */
export function createTrafficPulseMiddleware(options: ExpressMiddlewareOptions) {
  // Report /robots.txt because fetching it is session evidence for crawlers.
  const ignored = options.ignoredPaths || ['/favicon.ico', '/static'];

  return function trafficPulseMiddleware(req: ExpressRequestLike, res: ExpressResponseLike, next: () => void) {
    let handled = false;
    try {
      const path = String(req.path || req.url || '/').split(/[?#]/)[0];
      if (ignored.some((prefix) => path === prefix || path.startsWith(prefix.endsWith('/') ? prefix : prefix + '/'))) {
        next();
        return;
      }

      const rawUa = req.headers ? req.headers['user-agent'] : undefined;
      const ua = Array.isArray(rawUa) ? rawUa[0] || '' : rawUa || '';
      const rawXff = options.trustForwardedFor && req.headers ? req.headers['x-forwarded-for'] : undefined;
      const xff = Array.isArray(rawXff) ? rawXff.join(',') : rawXff;
      // The rightmost entry is appended by the trusted proxy. The leftmost entry is client-controlled.
      const xffParts = typeof xff === 'string' ? xff.split(',').map((p: string) => p.trim()).filter(Boolean) : [];
      const ip = (xffParts.length ? xffParts[xffParts.length - 1] : '') || req.socket?.remoteAddress || '';

      const visitorHeaders = pickVisitorHeaders(
        (n) => (req.headers ? req.headers[n] : undefined),
        { trustEdgeHeaders: options.trustEdgeHeaders }
      );

      let classification: ClassificationResult;
      try {
        classification = TrafficClassifier.classify({
          userAgent: ua,
          ip,
          method: req.method,
          path,
          headers: visitorHeaders,
        });
      } catch {
        classification = {
          actorType: 'unknown',
          actorName: 'Unknown',
          activityType: 'unknown',
          verificationStatus: 'unknown',
          confidence: 0.0,
          confidenceType: 'heuristic',
          evidence: [],
          reasonCodes: [],
          classifierVersion: CLASSIFIER_VERSION,
          classifiedAt: new Date().toISOString(),
          category: 'generic_bot',
          actorFamily: 'Unknown',
          intent: 'unknown',
          verifiedOrigin: false,
          signals: [],
        };
      }

      req.trafficPulse = classification;

      if (res && typeof res.setHeader === 'function') {
        res.setHeader('X-TrafficPulse-Category', classification.category);
        res.setHeader('X-TrafficPulse-ActorType', classification.actorType);
        res.setHeader('X-TrafficPulse-Verification', classification.verificationStatus);
        if (classification.botIdentifier) {
          res.setHeader('X-TrafficPulse-Bot', classification.botIdentifier);
        }
      }

      if (options.onClassified) {
        try {
          if (options.onClassified(req, res, classification)) {
            handled = true;
          }
        } catch {
          // Fail open so hook errors do not stop the request.
        }
      }

      if (!handled && options.siteId && options.apiHost) {
        const idempotencyKey = `mw_exp_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
        const rawReferer = req.headers ? req.headers['referer'] : undefined;
        const payload = {
          siteId: options.siteId,
          idempotencyKey,
          path,
          method: req.method,
          userAgent: ua,
          referer: Array.isArray(rawReferer) ? rawReferer[0] : rawReferer,
          clientIp: ip || undefined,
          visitorHeaders,
          utmSource: pickUtmSource(req.originalUrl || req.url),
          timestamp: new Date().toISOString(),
        };

        dispatchEventWithRetry({
          apiHost: options.apiHost,
          siteId: options.siteId,
          apiKey: options.apiKey,
          payload,
          timeoutMs: options.timeoutMs,
          maxRetries: options.maxRetries,
        }).catch(() => {});
      }
    } catch {
      // Fail open and continue to the next middleware.
    }

    if (!handled) {
      next();
    }
  };
}
