import { TrafficClassifier, ClassificationResult, CLASSIFIER_VERSION } from '@trafficpulse/classifier';
import { dispatchEventWithRetry, pickVisitorHeaders, pickUtmSource } from './dispatch';

export interface NextMiddlewareOptions {
  siteId: string;
  apiKey?: string;
  apiHost?: string;
  ignoredPaths?: string[];
  /**
   * Trust X-Forwarded-For and X-Real-IP for the visitor IP address.
   * Default is true because Next.js middleware has no socket address.
   * Set to false on self-hosted servers that clients can reach directly.
   */
  trustForwardedFor?: boolean;
  /**
   * Forward tp-* edge fingerprint headers set by a CDN rule (docs/EDGE.md).
   * Default is false so untrusted clients cannot spoof edge fingerprints.
   */
  trustEdgeHeaders?: boolean;
  timeoutMs?: number;
  maxRetries?: number;
  onClassified?: (req: Request, classification: ClassificationResult) => void | Response;
}

export interface NextFetchEventLike {
  waitUntil?: (promise: Promise<unknown>) => void;
}

/**
 * Next.js middleware for TrafficPulse.
 * Classifies requests with zero added origin delay and sends telemetry asynchronously.
 * Fails open so classifier or network errors never break the host site.
 */
export function withTrafficPulse(options: NextMiddlewareOptions) {
  // Report /robots.txt because fetching it is session evidence for crawlers.
  const ignored = options.ignoredPaths || [
    '/_next',
    '/favicon.ico',
    '/sitemap.xml',
    '/api/v1/events',
  ];

  return async function middleware(req: Request, event?: NextFetchEventLike) {
    try {
      const url = new URL(req.url);

      if (ignored.some((prefix) => url.pathname === prefix || url.pathname.startsWith(prefix.endsWith('/') ? prefix : prefix + '/'))) {
        return;
      }

      const ua = req.headers.get('user-agent') || '';
      const trustXff = options.trustForwardedFor !== false;
      const xffParts = trustXff
        ? (req.headers.get('x-forwarded-for') || '').split(',').map((p) => p.trim()).filter(Boolean)
        : [];
      // The rightmost entry is appended by the trusted platform proxy.
      const ip = (xffParts.length ? xffParts[xffParts.length - 1] : '') || (trustXff ? req.headers.get('x-real-ip') : '') || '';

      const visitorHeaders = pickVisitorHeaders(
        (n) => req.headers.get(n) || undefined,
        { trustEdgeHeaders: options.trustEdgeHeaders }
      );

      let classification: ClassificationResult;
      try {
        classification = TrafficClassifier.classify({
          userAgent: ua,
          ip,
          method: req.method,
          path: url.pathname,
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

      if (options.onClassified) {
        try {
          const customResponse = options.onClassified(req, classification);
          if (customResponse) return customResponse;
        } catch {
          // Fail open so hook errors do not stop the request.
        }
      }

      if (options.siteId && options.apiHost) {
        const idempotencyKey = `mw_next_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
        const payload = {
          siteId: options.siteId,
          idempotencyKey,
          path: url.pathname,
          method: req.method,
          userAgent: ua,
          referer: req.headers.get('referer') || undefined,
          clientIp: ip || undefined,
          visitorHeaders,
          utmSource: pickUtmSource(req.url),
          timestamp: new Date().toISOString(),
        };

        const dispatchPromise = dispatchEventWithRetry({
          apiHost: options.apiHost,
          siteId: options.siteId,
          apiKey: options.apiKey,
          payload,
          timeoutMs: options.timeoutMs,
          maxRetries: options.maxRetries,
        }).catch(() => {});

        if (event && typeof event.waitUntil === 'function') {
          event.waitUntil(dispatchPromise);
        }
      }
    } catch {
      // Fail open on unexpected errors.
      return;
    }
  };
}
