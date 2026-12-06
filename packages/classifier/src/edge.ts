/**
 * Edge fingerprints (Tier 3). A CDN or load balancer ends the TLS connection, so only it
 * can see the handshake. A connector copies what the edge saw into request headers (or,
 * on Cloudflare Workers, into request.cf) and the server integration forwards them.
 *
 * Everything here is pure and treats its input as untrusted text: each value is checked
 * against a strict format and dropped when it does not match. Nothing here changes a
 * label by itself. The values are stored, shown in the evidence view, queued for review
 * and, once a person approves one, matched as a known fact (kind "tls_fingerprint").
 *
 * JA4 is the key. JA3 is kept as a secondary value only: Chrome randomizes the order of
 * TLS extensions, so a JA3 hash of one browser changes from connection to connection.
 */

export const EDGE_SOURCES = ['cloudflare', 'fastly', 'akamai', 'other'] as const;
export type EdgeSource = (typeof EDGE_SOURCES)[number];

/** Canonical header names a CDN rule sets on the request it forwards to the origin. */
export const EDGE_HEADERS = {
  source: 'tp-edge',
  ja4: 'tp-ja4',
  ja3: 'tp-ja3',
  h2: 'tp-h2',
  tlsVersion: 'tp-tls-version',
  alpn: 'tp-alpn',
} as const;

export const EDGE_HEADER_NAMES: readonly string[] = Object.values(EDGE_HEADERS);

export type TlsVersion = '1.0' | '1.1' | '1.2' | '1.3';

export interface EdgeEvidence {
  source: EdgeSource;
  /** JA4 fingerprint, e.g. "t13d1516h2_8daaf6152771_b0da82dd1658". Lowercase. */
  ja4?: string;
  /** JA3 MD5 hash (32 hex characters). Unstable for browsers that randomize extensions. */
  ja3?: string;
  /** HTTP/2 fingerprint in the Akamai text format, e.g. "1:65536;3:1000|15663105|0|m,a,s,p". */
  h2?: string;
  tlsVersion?: TlsVersion;
  alpn?: 'h2' | 'h3' | 'http/1.1';
}

// <t|q|d><TLS version 2 chars><d|i><2-digit cipher count><2-digit extension count><ALPN 2 chars>_<12 hex>_<12 hex>
const JA4_RE = /^[tqd][0-9a-z]{2}[di][0-9]{2}[0-9]{2}[0-9a-z]{2}_[0-9a-f]{12}_[0-9a-f]{12}$/;
const JA3_RE = /^[0-9a-f]{32}$/;
// SETTINGS|WINDOW_UPDATE|PRIORITY|pseudo-header order
const H2_RE = /^[0-9:;]{1,120}\|[0-9]{1,10}\|[0-9a-z:,;-]{1,40}\|[masp,]{1,10}$/;

/** Longest value of any edge header that is read; longer input is dropped. */
export const MAX_EDGE_VALUE_LENGTH = 160;

export function isJa4(value: string): boolean {
  return JA4_RE.test(value);
}

export function isJa3(value: string): boolean {
  return JA3_RE.test(value);
}

export function normalizeTlsVersion(raw: unknown): TlsVersion | undefined {
  if (typeof raw !== 'string') return undefined;
  const m = /^(?:tlsv?)?\s*(1\.[0-3])$/i.exec(raw.trim());
  return m ? (m[1] as TlsVersion) : undefined;
}

function normalizeAlpn(raw: unknown): EdgeEvidence['alpn'] | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'h2' || v === 'h3' || v === 'http/1.1') return v;
  if (v === 'http/2' || v === 'http/2.0') return 'h2';
  if (v === 'http/3') return 'h3';
  return undefined;
}

function cleanSource(raw: unknown): EdgeSource {
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return (EDGE_SOURCES as readonly string[]).includes(v) ? (v as EdgeSource) : 'other';
}

function clean(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim();
  return v.length > 0 && v.length <= MAX_EDGE_VALUE_LENGTH ? v : undefined;
}

function build(source: EdgeSource, v: { ja4?: unknown; ja3?: unknown; h2?: unknown; tlsVersion?: unknown; alpn?: unknown }): EdgeEvidence | undefined {
  const ja4 = clean(v.ja4)?.toLowerCase();
  const ja3 = clean(v.ja3)?.toLowerCase();
  const h2 = clean(v.h2);
  const out: EdgeEvidence = { source };
  if (ja4 && JA4_RE.test(ja4)) out.ja4 = ja4;
  if (ja3 && JA3_RE.test(ja3)) out.ja3 = ja3;
  if (h2 && H2_RE.test(h2)) out.h2 = h2;
  const tls = normalizeTlsVersion(v.tlsVersion);
  if (tls) out.tlsVersion = tls;
  const alpn = normalizeAlpn(v.alpn);
  if (alpn) out.alpn = alpn;
  return out.ja4 || out.ja3 || out.h2 || out.tlsVersion || out.alpn ? out : undefined;
}

/**
 * Reads the canonical edge headers (set by a Fastly, Akamai or other CDN rule, or by the
 * Cloudflare adapter below). Returns undefined when no valid value is present.
 *
 * The caller must only trust these headers from an authenticated integration, and the
 * CDN rule must overwrite any copy a visitor sent.
 */
export function parseEdgeHeaders(get: (name: string) => string | undefined | null): EdgeEvidence | undefined {
  return build(cleanSource(get(EDGE_HEADERS.source)), {
    ja4: get(EDGE_HEADERS.ja4),
    ja3: get(EDGE_HEADERS.ja3),
    h2: get(EDGE_HEADERS.h2),
    tlsVersion: get(EDGE_HEADERS.tlsVersion),
    alpn: get(EDGE_HEADERS.alpn),
  });
}

/** Same as parseEdgeHeaders for a plain record of forwarded headers. */
export function parseEdgeFromRecord(headers: Record<string, string | string[] | undefined> | undefined): EdgeEvidence | undefined {
  if (!headers) return undefined;
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const s = Array.isArray(v) ? v[0] : v;
    if (typeof s === 'string') lower[k.toLowerCase()] = s;
  }
  return parseEdgeHeaders((n) => lower[n]);
}

/** The parts of Cloudflare's request.cf object that carry handshake data. */
export interface CloudflareCf {
  tlsVersion?: string;
  httpProtocol?: string;
  botManagement?: { ja3Hash?: string; ja4?: string };
}

/**
 * Cloudflare Workers: request.cf.tlsVersion and request.cf.httpProtocol are on every
 * plan. request.cf.botManagement.ja3Hash and .ja4 need Bot Management (Enterprise), so
 * on other plans only the version and protocol are present and no fingerprint is stored.
 */
export function edgeFromCloudflareCf(cf: CloudflareCf | undefined | null): EdgeEvidence | undefined {
  if (!cf || typeof cf !== 'object') return undefined;
  return build('cloudflare', {
    ja4: cf.botManagement?.ja4,
    ja3: cf.botManagement?.ja3Hash,
    tlsVersion: cf.tlsVersion,
    alpn: cf.httpProtocol,
  });
}

/** The canonical header set for an EdgeEvidence value (used by connectors that forward it). */
export function edgeToHeaders(edge: EdgeEvidence): Record<string, string> {
  const out: Record<string, string> = { [EDGE_HEADERS.source]: edge.source };
  if (edge.ja4) out[EDGE_HEADERS.ja4] = edge.ja4;
  if (edge.ja3) out[EDGE_HEADERS.ja3] = edge.ja3;
  if (edge.h2) out[EDGE_HEADERS.h2] = edge.h2;
  if (edge.tlsVersion) out[EDGE_HEADERS.tlsVersion] = edge.tlsVersion;
  if (edge.alpn) out[EDGE_HEADERS.alpn] = edge.alpn;
  return out;
}

/** The value a known fact or review item uses for this evidence: JA4 when present, else JA3. */
export function fingerprintKey(edge: EdgeEvidence | undefined): string | undefined {
  return edge?.ja4 ?? edge?.ja3;
}

/**
 * Whether a stored value is a fingerprint a person can approve as a known fact
 * (JA4, or a JA3 hash). Lowercased.
 */
export function normalizeFingerprint(value: string): string | null {
  const v = value.trim().toLowerCase();
  return JA4_RE.test(v) || JA3_RE.test(v) ? v : null;
}
