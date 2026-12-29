/**
 * Visitor request headers that server-side integrations forward to the ingestion API.
 *
 * The list is shared by the middleware (which picks them) and the ingestion API (which
 * accepts only these), so both sides always agree. Each header is used by the evidence
 * scorer for consistency checks, or kept for signed-request verification (Web Bot Auth).
 *
 * Cookies, Authorization and similar headers are never forwarded.
 */
export const FORWARDED_VISITOR_HEADERS = [
  // Content negotiation
  'accept',
  'accept-language',
  'accept-encoding',
  // User-Agent client hints (Chromium browsers send these on every request)
  'sec-ch-ua',
  'sec-ch-ua-mobile',
  'sec-ch-ua-platform',
  // Fetch metadata (sent by all current browsers on navigations)
  'sec-fetch-site',
  'sec-fetch-mode',
  'sec-fetch-dest',
  'sec-fetch-user',
  'upgrade-insecure-requests',
  // Android WebView: the embedding app's package name (in-app browser detection)
  'x-requested-with',
  // Declared contact address used by some crawlers
  'from',
  // Proxy chain hint
  'via',
  // HTTP Message Signatures / Web Bot Auth: the signed @authority is the Host header
  'host',
  'signature',
  'signature-input',
  'signature-agent',
  // Edge fingerprints set by a CDN connector (see edge.ts). A CDN rule must overwrite
  // any copy the visitor sent. The ingestion API honours them only with an API key.
  'tp-edge',
  'tp-ja4',
  'tp-ja3',
  'tp-h2',
  'tp-tls-version',
  'tp-alpn',
] as const;

export type ForwardedVisitorHeader = (typeof FORWARDED_VISITOR_HEADERS)[number];

/** Maximum stored length of one forwarded header value. */
export const MAX_FORWARDED_HEADER_LENGTH = 512;

/** Signature headers can be longer than ordinary headers. */
const LONG_HEADERS = new Set<string>(['signature', 'signature-input', 'signature-agent']);
const MAX_SIGNATURE_HEADER_LENGTH = 2048;

export function maxHeaderLength(name: string): number {
  return LONG_HEADERS.has(name) ? MAX_SIGNATURE_HEADER_LENGTH : MAX_FORWARDED_HEADER_LENGTH;
}

/**
 * Picks the allowlisted visitor headers using a getter, so it works with Node, Fetch
 * and Express header objects. Values are truncated. Empty values are dropped.
 */
export function pickForwardedHeaders(get: (name: string) => string | string[] | undefined | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of FORWARDED_VISITOR_HEADERS) {
    let v = get(name);
    if (Array.isArray(v)) v = v.join(', ');
    if (typeof v === 'string' && v.length > 0) out[name] = v.slice(0, maxHeaderLength(name));
  }
  return out;
}

/**
 * Reads a header from a plain record in a case-insensitive way.
 */
export function readHeader(headers: Record<string, string | string[] | undefined> | undefined, name: string): string {
  if (!headers) return '';
  const lower = name.toLowerCase();
  let v = headers[lower];
  if (v === undefined) {
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === lower) {
        v = headers[key];
        break;
      }
    }
  }
  if (Array.isArray(v)) return v[0] || '';
  return v || '';
}
