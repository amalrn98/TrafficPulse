import { NextRequest, NextResponse } from 'next/server';
import { dbStore } from '@/lib/db';
import { validateIngestPayload } from '@/lib/validation';
import { ingestionRateLimiter, invalidKeyRateLimiter, siteRateLimiter } from '@/lib/rate-limit';
import { extractClientIp } from '@/lib/ip-utils';
import { processEvent, IngestJob } from '@/lib/pipeline';
import { getQueue } from '@/lib/queue';
import { logger } from '@/lib/logger';
import { metricsRegistry } from '@/lib/metrics';
import { pickForwardedHeaders, readHeader } from '@trafficpulse/classifier';
import { randomUUID } from 'crypto';
import { isIP } from 'net';

const MAX_PAYLOAD_BYTES = 64 * 1024; // 64 KB limit
const MAX_CONCURRENT_SCRYPT = 8;
let activeScryptLookups = 0;

/**
 * Builds CORS headers. When the origin is not allowed the Allow-Origin header is
 * omitted (never the literal string "null", which matches opaque origins).
 */
function buildCorsHeaders(origin: string | null, siteDomain?: string): Record<string, string> {
  let allowedOrigin: string | null = null;
  if (origin) {
    try {
      const parsed = new URL(origin);
      const host = parsed.hostname.toLowerCase();
      const isLocalDev =
        process.env.NODE_ENV !== 'production' && (host === 'localhost' || host === '127.0.0.1');
      const schemeOk = process.env.NODE_ENV !== 'production' || parsed.protocol === 'https:';
      if (schemeOk && siteDomain) {
        const target = siteDomain.toLowerCase();
        if (host === target || host.endsWith(`.${target}`) || isLocalDev) allowedOrigin = origin;
      } else if (isLocalDev) {
        allowedOrigin = origin;
      }
    } catch {
      allowedOrigin = null;
    }
  }

  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With, X-Api-Key, X-Idempotency-Key, X-Request-Id',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (allowedOrigin) headers['Access-Control-Allow-Origin'] = allowedOrigin;
  return headers;
}

/** Reads the request body as text and aborts once it exceeds maxBytes. */
async function readBodyLimited(req: NextRequest, maxBytes: number): Promise<string | null> {
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function OPTIONS(req: NextRequest) {
  const transportIp = extractClientIp(req.headers);
  if (transportIp) {
    const limit = await ingestionRateLimiter.check(`ip:${transportIp}`);
    if (!limit.allowed) {
      return new NextResponse(null, { status: 429, headers: { 'Retry-After': String(limit.retryAfterSec || 1) } });
    }
  }
  const origin = req.headers.get('origin');
  const siteId = req.nextUrl.searchParams.get('siteId');
  let siteDomain: string | undefined;
  if (siteId && siteId.length <= 64 && /^[a-zA-Z0-9_\-.]+$/.test(siteId)) {
    const site = await dbStore.getSiteById(siteId);
    siteDomain = site?.domain;
  }
  return new NextResponse(null, { status: 204, headers: buildCorsHeaders(origin, siteDomain) });
}

export async function POST(req: NextRequest) {
  const startTime = performance.now();
  const rawRequestId = req.headers.get('x-request-id') || '';
  const requestId = /^[A-Za-z0-9._-]{1,64}$/.test(rawRequestId) ? rawRequestId : randomUUID();
  const origin = req.headers.get('origin');
  let corsHeaders: Record<string, string> = {
    ...buildCorsHeaders(origin),
    'X-Request-Id': requestId,
  };

  const reject = (
    reason: string,
    status: number,
    body: Record<string, unknown>,
    extraHeaders: Record<string, string> = {}
  ) => {
    metricsRegistry.recordIngestRejection(reason);
    return NextResponse.json(body, { status, headers: { ...corsHeaders, ...extraHeaders } });
  };

  // 0. Cheap per-IP limit before parsing (only when a trustworthy IP is available).
  //    A server integration sends every visitor's event from one address, so a request that
  //    carries an API key skips this limit and uses invalidKeyRateLimiter / siteRateLimiter.
  const transportIp = extractClientIp(req.headers);
  const ipLimited = async () => {
    if (!transportIp) return null;
    const ipLimit = await ingestionRateLimiter.check(`ip:${transportIp}`);
    if (ipLimit.allowed) return null;
    return reject(
      'rate_limit_exceeded',
      429,
      { error: 'Too Many Requests', code: 'RATE_LIMIT_EXCEEDED', retryAfterSec: ipLimit.retryAfterSec },
      { 'Retry-After': String(ipLimit.retryAfterSec || 1) }
    );
  };
  const authHeader = req.headers.get('authorization') || '';
  const apiKeyHeader = req.headers.get('x-api-key') || '';
  const candidateApiKey = (authHeader.startsWith('Bearer ') ? authHeader.substring(7) : apiKeyHeader).trim();
  const keyed = candidateApiKey.length > 0;
  if (!keyed) {
    const limited = await ipLimited();
    if (limited) return limited;
  }

  // 1. Enforce payload size limit (declared and actual).
  const contentLength = req.headers.get('content-length');
  if (contentLength && parseInt(contentLength, 10) > MAX_PAYLOAD_BYTES) {
    return reject('payload_too_large', 413, { error: 'Payload Too Large', code: 'PAYLOAD_TOO_LARGE', maxBytes: MAX_PAYLOAD_BYTES });
  }
  const bodyText = await readBodyLimited(req, MAX_PAYLOAD_BYTES);
  if (bodyText === null) {
    return reject('payload_too_large', 413, { error: 'Payload Too Large', code: 'PAYLOAD_TOO_LARGE', maxBytes: MAX_PAYLOAD_BYTES });
  }

  // 2. Parse JSON body safely.
  let rawBody: unknown;
  try {
    rawBody = JSON.parse(bodyText);
  } catch {
    return reject('invalid_json', 400, { error: 'Bad Request', code: 'INVALID_JSON', message: 'Request body must be valid JSON' });
  }

  // 3. Schema validation and sanitisation. Server callers must pass the visitor User-Agent
  //    in the body so the integration's own User-Agent is never used as a fallback.
  const validation = validateIngestPayload(
    rawBody,
    keyed ? undefined : (req.headers.get('user-agent') || undefined)
  );
  if (validation.error || !validation.data) {
    logger.warn('Event rejected: schema validation failure', {
      requestId,
      field: validation.error?.field,
      error: validation.error?.message,
    });
    return reject('validation_failed', 400, {
      error: 'Validation Error',
      code: 'VALIDATION_FAILED',
      field: validation.error?.field,
      message: validation.error?.message,
    });
  }
  const payload = validation.data;

  try {
    // 4. Site authentication.
    //    - With an API key: the key must be valid. There is no fallback to siteId lookup.
    //    - Without a key (browser beacon): look up the public siteId and require an Origin
    //      that matches the registered domain (HTTPS in production).
    let site;
    if (keyed) {
      const isCached = dbStore.hasCachedApiKey(candidateApiKey);
      if (!isCached) {
        const keyLimit = await invalidKeyRateLimiter.check(`key:${transportIp || 'global'}`);
        if (!keyLimit.allowed) {
          return reject(
            'rate_limit_exceeded',
            429,
            { error: 'Too Many Requests', code: 'RATE_LIMIT_EXCEEDED', retryAfterSec: keyLimit.retryAfterSec },
            { 'Retry-After': String(keyLimit.retryAfterSec || 1) }
          );
        }
        if (activeScryptLookups >= MAX_CONCURRENT_SCRYPT) {
          return reject(
            'rate_limit_exceeded',
            429,
            { error: 'Too Many Requests', code: 'AUTH_BUSY', retryAfterSec: 1 },
            { 'Retry-After': '1' }
          );
        }
        activeScryptLookups++;
      }
      try {
        site = await dbStore.getSiteByApiKey(candidateApiKey, payload.siteId);
      } finally {
        if (!isCached) activeScryptLookups--;
      }
      if (!site) {
        const limited = await ipLimited();
        if (limited) return limited;
        return reject('unauthorized', 401, { error: 'Unauthorized', code: 'INVALID_API_KEY', message: 'Invalid or revoked API key' });
      }
      if (payload.siteId !== site.id) {
        return reject('site_mismatch', 403, { error: 'Forbidden', code: 'SITE_MISMATCH', message: 'siteId does not match the API key' });
      }
    } else {
      if (process.env.REQUIRE_API_KEY === 'true') {
        return reject('unauthorized', 401, { error: 'Unauthorized', code: 'API_KEY_REQUIRED', message: 'An API key is required' });
      }
      site = await dbStore.getSiteById(payload.siteId);
      if (!site) {
        return reject('unauthorized', 401, { error: 'Unauthorized', code: 'SITE_NOT_FOUND', message: 'Unknown site' });
      }
      if (!origin) {
        return reject('unauthorized', 401, { error: 'Unauthorized', code: 'API_KEY_REQUIRED', message: 'Server-side callers must send an API key' });
      }
    }

    corsHeaders = { ...buildCorsHeaders(origin, site.domain), 'X-Request-Id': requestId };

    if (!keyed && !corsHeaders['Access-Control-Allow-Origin']) {
      return reject('origin_mismatch', 403, { error: 'Forbidden', code: 'ORIGIN_MISMATCH', message: 'Request origin does not match registered site domain' });
    }

    // 5. Per-site ceiling (after auth so unknown ids never allocate buckets).
    const siteLimit = await siteRateLimiter.check(`site:${site.id}`);
    if (!siteLimit.allowed) {
      return reject(
        'rate_limit_exceeded',
        429,
        { error: 'Too Many Requests', code: 'RATE_LIMIT_EXCEEDED', retryAfterSec: siteLimit.retryAfterSec },
        { 'Retry-After': String(siteLimit.retryAfterSec || 1) }
      );
    }

    // 6. Effective visitor IP and allowlisted headers.
    let clientIp = transportIp;
    let headerRecord: Record<string, string> | undefined;
    if (keyed) {
      clientIp = payload.clientIp && isIP(payload.clientIp) ? payload.clientIp : '';
      // Transport headers belong to the integration, not the visitor.
      headerRecord = payload.visitorHeaders;
    } else {
      const rawHeaders: Record<string, string> = {};
      req.headers.forEach((val, key) => {
        rawHeaders[key] = val;
      });
      headerRecord = pickForwardedHeaders((n) => readHeader(rawHeaders, n));
    }

    // The event id drops duplicates and separates retries from replayed signatures.
    const headerKey = (req.headers.get('x-idempotency-key') || '').trim();
    const idempotencyKey =
      payload.idempotencyKey || (headerKey && headerKey.length <= 128 ? headerKey : undefined);

    const job: IngestJob = {
      requestId,
      site: { id: site.id, domain: site.domain, isDemo: site.isDemo },
      keyed,
      payload,
      clientIp,
      headerRecord,
      idempotencyKey,
    };

    // 7a. Queue mode (INGEST_MODE=queue): hand the job to a worker and answer 202.
    const queue = getQueue();
    if (queue) {
      try {
        const queuedHeaders = headerRecord ? pickForwardedHeaders((n) => readHeader(headerRecord, n)) : undefined;
        const queued = await queue.enqueue({ ...job, headerRecord: queuedHeaders });
        return NextResponse.json(
          { success: true, queued: true, idempotencyKey: queued.idempotencyKey },
          { status: 202, headers: corsHeaders }
        );
      } catch (err) {
        logger.warn('Queue unavailable. Processing the event inline.', {
          requestId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // 7b. Classify, store, judge the session, and count for review.
    const processed = await processEvent(job);
    const session = processed.session;

    logger.info('Event ingested successfully', {
      requestId,
      siteId: site.id,
      actorType: processed.actorType,
      verificationStatus: processed.verificationStatus,
      isDuplicate: processed.isDuplicate,
      durationMs: Math.round((performance.now() - startTime) * 100) / 100,
    });

    // Unkeyed browser beacons receive only acknowledgement fields so callers cannot use
    // the endpoint as a classification oracle.
    if (!keyed) {
      return NextResponse.json(
        {
          success: true,
          eventId: processed.eventId,
        },
        { status: processed.isDuplicate ? 200 : 201, headers: corsHeaders }
      );
    }

    return NextResponse.json(
      {
        success: true,
        eventId: processed.eventId,
        actorType: processed.actorType,
        verificationStatus: processed.verificationStatus,
        category: processed.category,
        confidence: processed.confidence,
        confidenceType: processed.confidenceType,
        decidedBy: processed.decidedBy,
        referralType: processed.referralType,
        clientOs: processed.clientOs,
        inAppBrowser: processed.inAppBrowser,
        inAppName: processed.inAppName,
        vendorId: processed.vendorId,
        agentMode: processed.agentMode,
        signatureStatus: processed.signatureStatus,
        signatureAgent: processed.signatureAgent,
        edgeSource: processed.edgeSource,
        sessionId: session?.sessionId,
        sessionActorType: session?.actorType,
        sessionRevised: session?.revised,
        isDuplicate: processed.isDuplicate,
      },
      { status: processed.isDuplicate ? 200 : 201, headers: corsHeaders }
    );
  } catch (err: unknown) {
    logger.error('Ingestion pipeline error', {
      requestId,
      error: err instanceof Error ? err.message : String(err),
    });
    return reject('internal_error', 500, {
      error: 'Internal Server Error',
      code: 'INGESTION_ERROR',
      message: 'An internal error occurred while processing the event',
    });
  }
}
