import crypto from 'crypto';

/**
 * Verification of signed JSON Web Tokens from an identity-aware proxy (SSO, DEC-042).
 * RS256, PS256 and ES256 only. No `none`, no HMAC (a shared secret would let the dashboard
 * mint tokens). Keys come from the provider's JWKS URL, cached and refetched when an unknown
 * key id appears (at most once a minute).
 */

export interface JwtCheck {
  issuer: string;
  audience: string;
  /** Allowed clock skew in seconds. */
  leewaySec?: number;
  now?: number;
}

export type JwtClaims = Record<string, unknown> & { iss?: string; aud?: string | string[]; exp?: number; nbf?: number; sub?: string };

const ALGS: Record<string, { hash: string; ec?: boolean; pss?: boolean }> = {
  RS256: { hash: 'sha256' },
  PS256: { hash: 'sha256', pss: true },
  ES256: { hash: 'sha256', ec: true },
};

function b64url(s: string): Buffer {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('jwt: bad encoding');
  return Buffer.from(s, 'base64url');
}

export interface JwkKey {
  kid?: string;
  kty: string;
  alg?: string;
  use?: string;
  [k: string]: unknown;
}

export interface KeySource {
  getKey(kid: string | undefined): Promise<crypto.KeyObject | undefined>;
  getKeyEntry?(kid: string | undefined): Promise<{ key: crypto.KeyObject; alg?: string } | undefined>;
}

const MAX_JWKS_BYTES = 256 * 1024;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Verifies the signature and standard claims. Returns the claims or throws. */
export async function verifyJwt(token: string, keys: KeySource, check: JwtCheck): Promise<JwtClaims> {
  if (token.length > 16384) throw new Error('jwt: too long');
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('jwt: malformed');
  const rawHeader = JSON.parse(b64url(parts[0]).toString('utf8'));
  if (!isPlainObject(rawHeader)) throw new Error('jwt: malformed header');
  const header = rawHeader as { alg?: unknown; kid?: unknown; typ?: unknown };
  const algName = typeof header.alg === 'string' ? header.alg : '';
  const alg = ALGS[algName];
  if (!alg) throw new Error(`jwt: algorithm ${String(header.alg)} not allowed`);
  const kid = typeof header.kid === 'string' ? header.kid : undefined;
  const entry = keys.getKeyEntry ? await keys.getKeyEntry(kid) : undefined;
  const key = entry ? entry.key : await keys.getKey(kid);
  if (!key) throw new Error('jwt: unknown key');
  if (entry?.alg && entry.alg !== algName) throw new Error(`jwt: key pinned to ${entry.alg}, not ${algName}`);
  // Check key type and strength so a weak or mismatched key is never accepted.
  const type = key.asymmetricKeyType;
  const keyFits = alg.ec
    ? type === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1'
    : alg.pss
      ? (type === 'rsa' || type === 'rsa-pss') && (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048
      : type === 'rsa' && (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048;
  if (!keyFits) throw new Error(`jwt: key does not match algorithm ${algName}`);
  const data = Buffer.from(`${parts[0]}.${parts[1]}`);
  const sig = b64url(parts[2]);
  const ok = crypto.verify(
    alg.hash,
    data,
    alg.ec
      ? { key, dsaEncoding: 'ieee-p1363' }
      : alg.pss
        ? { key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST }
        : key,
    sig
  );
  if (!ok) throw new Error('jwt: bad signature');

  const rawClaims = JSON.parse(b64url(parts[1]).toString('utf8'));
  if (!isPlainObject(rawClaims)) throw new Error('jwt: malformed claims');
  const claims = rawClaims as JwtClaims;
  const now = check.now ?? Math.floor(Date.now() / 1000);
  const leeway = check.leewaySec ?? 60;
  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || now > claims.exp + leeway) {
    throw new Error('jwt: expired or no exp');
  }
  if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || !Number.isFinite(claims.nbf) || now + leeway < claims.nbf)) {
    throw new Error('jwt: not yet valid');
  }
  if (claims.iss !== check.issuer) throw new Error('jwt: wrong issuer');
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(check.audience)) throw new Error('jwt: wrong audience');
  return claims;
}

async function readLimitedText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error('JWKS response too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** JWKS fetched over HTTPS and cached. */
export class JwksKeySource implements KeySource {
  private keys = new Map<string, { key: crypto.KeyObject; alg?: string }>();
  private fetchedAt = 0;
  private lastAttemptAt = 0;
  private inflight?: Promise<void>;

  constructor(
    private readonly url: string,
    private readonly ttlMs = 10 * 60_000,
    private readonly minRefetchMs = 60_000,
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  /** Loads a key set directly (for tests or a static JWKS file). */
  load(jwks: { keys?: JwkKey[] }): void {
    const next = new Map<string, { key: crypto.KeyObject; alg?: string }>();
    const unnamedKeys: Array<{ key: crypto.KeyObject; alg?: string }> = [];
    for (const k of jwks.keys || []) {
      if (!isPlainObject(k)) continue;
      if (k.use && k.use !== 'sig') continue;
      if (k.kty !== 'RSA' && k.kty !== 'EC') continue;
      // Ignore keys pinned to algorithms this verifier does not accept.
      if (k.alg && !ALGS[k.alg]) continue;
      try {
        const obj = crypto.createPublicKey({ key: k as crypto.JsonWebKey, format: 'jwk' });
        if ((obj.asymmetricKeyType === 'rsa' || obj.asymmetricKeyType === 'rsa-pss') && (obj.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
          continue;
        }
        const entry = { key: obj, alg: typeof k.alg === 'string' ? k.alg : undefined };
        const kid = typeof k.kid === 'string' && k.kid.length > 0 ? k.kid : '';
        if (kid) {
          next.set(kid, entry);
        } else {
          unnamedKeys.push(entry);
        }
      } catch {
        // Ignore keys that Node cannot parse.
      }
    }
    // Accept an unnamed key only when the set contains a single unnamed key.
    if (unnamedKeys.length === 1) {
      next.set('', unnamedKeys[0]);
    }
    this.keys = next;
    this.fetchedAt = Date.now();
  }

  private async refresh(): Promise<void> {
    if (!this.inflight) {
      this.lastAttemptAt = Date.now();
      this.inflight = (async () => {
        try {
          const res = await this.fetchImpl(this.url, { signal: AbortSignal.timeout(5000), redirect: 'error' });
          if (!res.ok) {
            await res.body?.cancel().catch(() => {});
            throw new Error(`JWKS HTTP ${res.status}`);
          }
          const text = await readLimitedText(res, MAX_JWKS_BYTES);
          this.load(JSON.parse(text) as { keys?: JwkKey[] });
        } finally {
          this.inflight = undefined;
        }
      })();
    }
    return this.inflight;
  }

  async getKeyEntry(kid: string | undefined): Promise<{ key: crypto.KeyObject; alg?: string } | undefined> {
    const now = Date.now();
    const age = now - this.fetchedAt;
    const sinceAttempt = now - this.lastAttemptAt;
    const id = kid || '';
    const needsInitial = this.fetchedAt === 0 && (this.lastAttemptAt === 0 || sinceAttempt > this.minRefetchMs);
    const needsTtl = this.fetchedAt > 0 && age > this.ttlMs && sinceAttempt > this.minRefetchMs;
    const needsUnknownKid = !this.keys.has(id) && sinceAttempt > this.minRefetchMs;
    if (needsInitial || needsTtl || needsUnknownKid) {
      try {
        await this.refresh();
      } catch {
        // Keep the cached keys until the next permitted refresh attempt.
      }
    }
    if (this.keys.has(id)) return this.keys.get(id);
    // Allow a provider with one named key when the token omits kid.
    if (!kid && this.keys.size === 1) return [...this.keys.values()][0];
    return undefined;
  }

  async getKey(kid: string | undefined): Promise<crypto.KeyObject | undefined> {
    return (await this.getKeyEntry(kid))?.key;
  }
}
