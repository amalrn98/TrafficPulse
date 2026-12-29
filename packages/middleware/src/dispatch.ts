import { pickForwardedHeaders, EDGE_HEADER_NAMES } from '@trafficpulse/classifier';

/**
 * Pick visitor headers allowed for server-side evidence scoring.
 * The allowlist is defined in @trafficpulse/classifier (FORWARDED_VISITOR_HEADERS).
 */
export function pickVisitorHeaders(
  get: (name: string) => string | string[] | undefined | null,
  options: { trustEdgeHeaders?: boolean } = {}
): Record<string, string> {
  const picked = pickForwardedHeaders(get);
  if (!options.trustEdgeHeaders) {
    for (const name of EDGE_HEADER_NAMES) delete picked[name];
  }
  return picked;
}

/**
 * Read utm_source from a request URL.
 * Do not forward other query parameters because they can contain tokens or personal data.
 */
export function pickUtmSource(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const v = new URL(url, 'http://placeholder.invalid').searchParams.get('utm_source');
    return v ? v.slice(0, 128) : undefined;
  } catch {
    return undefined;
  }
}

/** Longest wait used from a 429 Retry-After header. */
const MAX_RETRY_AFTER_MS = 5000;

export function parseRetryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta > 0) {
      return Math.min(delta, MAX_RETRY_AFTER_MS);
    }
  }
  return undefined;
}

export interface DispatchOptions {
  apiHost: string;
  siteId: string;
  apiKey?: string;
  payload: Record<string, unknown>;
  timeoutMs?: number;
  maxRetries?: number;
}

/**
 * Send an event payload to TrafficPulse with bounded retries and a timeout.
 * This function is non-blocking and fails open without throwing.
 */
export async function dispatchEventWithRetry(options: DispatchOptions): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 3000;
  const maxRetries = options.maxRetries ?? 2;
  const ingestUrl = `${options.apiHost.replace(/\/$/, '')}/api/v1/events`;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Idempotency-Key': String(options.payload.idempotencyKey || ''),
  };
  if (options.apiKey) {
    headers['Authorization'] = `Bearer ${options.apiKey}`;
  }

  const body = JSON.stringify(options.payload);
  let retryDelayMs: number | undefined;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetch(ingestUrl, {
        method: 'POST',
        headers,
        body,
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (res.status === 429) {
        retryDelayMs = parseRetryAfterMs(res.headers.get('retry-after'));
      }
      await res.body?.cancel().catch(() => {});

      // Stop on success or 4xx client errors, except 429 which retries after a capped wait.
      if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 429)) {
        return;
      }
    } catch {
      clearTimeout(timer);
    }

    if (attempt < maxRetries) {
      const delayMs = retryDelayMs ?? Math.min(50 * Math.pow(2, attempt), 300);
      retryDelayMs = undefined;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}
