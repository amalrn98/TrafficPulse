import {
  TrafficClassifier,
  ClassificationResult,
  CLASSIFIER_VERSION,
  edgeFromCloudflareCf,
  edgeToHeaders,
} from '@trafficpulse/classifier';
import { dispatchEventWithRetry, pickVisitorHeaders, pickUtmSource } from './dispatch';

export interface CloudflareExecutionContextLike {
  waitUntil?: (promise: Promise<unknown>) => void;
}

export interface CloudflareWorkerOptions {
  siteId: string;
  apiKey?: string;
  apiHost?: string;
  timeoutMs?: number;
  maxRetries?: number;
  onClassified?: (request: Request, classification: ClassificationResult) => Promise<Response | null>;
}

/**
 * Wrap a Cloudflare Worker fetch handler for TrafficPulse.
 * Runs non-blocking and fails open on errors.
 */
export function trafficPulseWorker<TEnv = unknown>(
  handler: (request: Request, env: TEnv, ctx: CloudflareExecutionContextLike) => Promise<Response>,
  options: CloudflareWorkerOptions
) {
  return async function (request: Request, env: TEnv, ctx: CloudflareExecutionContextLike): Promise<Response> {
    let classification: ClassificationResult;
    let url: URL | undefined;
    const ua = request.headers.get('user-agent') || '';
    const ip = request.headers.get('cf-connecting-ip') || '';
    const visitorHeaders = pickVisitorHeaders((n) => request.headers.get(n) || undefined);

    try {
      url = new URL(request.url);
      classification = TrafficClassifier.classify({
        userAgent: ua,
        ip,
        method: request.method,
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
        const intercepted = await options.onClassified(request, classification);
        if (intercepted) return intercepted;
      } catch {
        // Fail open so hook failures allow the request through.
      }
    }

    if (url && options.siteId && options.apiHost && ctx && typeof ctx.waitUntil === 'function') {
      // Only attach edge headers read from request.cf because visitors can spoof incoming tp-* headers.
      const eventHeaders = { ...visitorHeaders };
      try {
        const edge = edgeFromCloudflareCf((request as { cf?: unknown }).cf as Parameters<typeof edgeFromCloudflareCf>[0]);
        if (edge) Object.assign(eventHeaders, edgeToHeaders(edge));
      } catch {
        // Fail open and send no edge evidence.
      }
      const idempotencyKey = `mw_cf_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
      const payload = {
        siteId: options.siteId,
        idempotencyKey,
        path: url.pathname,
        method: request.method,
        userAgent: ua,
        referer: request.headers.get('referer') || undefined,
        clientIp: ip || undefined,
        visitorHeaders: eventHeaders,
        utmSource: pickUtmSource(request.url),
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

      ctx.waitUntil(dispatchPromise);
    }

    const response = await handler(request, env, ctx);
    // Do not wrap WebSocket upgrades (101) or bodyless status codes (204, 304).
    if (response.status === 101 || response.status === 204 || response.status === 304) {
      return response;
    }
    try {
      const modifiedResponse = new Response(response.body, response);
      modifiedResponse.headers.set('X-TrafficPulse-Category', classification.category);
      modifiedResponse.headers.set('X-TrafficPulse-ActorType', classification.actorType);
      modifiedResponse.headers.set('X-TrafficPulse-Verification', classification.verificationStatus);
      if (classification.botIdentifier) {
        modifiedResponse.headers.set('X-TrafficPulse-Bot', classification.botIdentifier);
      }
      return modifiedResponse;
    } catch {
      return response;
    }
  };
}
