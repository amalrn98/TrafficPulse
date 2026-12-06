import crypto from 'crypto';

/**
 * Verification of signed JSON Web Tokens from an identity-aware proxy (SSO, DEC-042).
 * RS256, PS256 and ES256 only; no `none`, no HMAC (a shared secret would let the dashboard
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
}

/** Verifies the signature and the standard claims; returns the claims or throws. */
export async function verifyJwt(token: string, keys: KeySource, check: JwtCheck): Promise<JwtClaims> {
  if (token.length > 16384) throw new Error('jwt: too long');
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('jwt: malformed');
  const header = JSON.parse(b64url(parts[0]).toString('utf8')) as { alg?: string; kid?: string; typ?: string };
  const alg = ALGS[header.alg || ''];
  if (!alg) throw new Error(`jwt: algorithm ${String(header.alg)} not allowed`);
  const key = await keys.getKey(header.kid);
  if (!key) throw new Error('jwt: unknown key');
  // The header picks the algorithm, so the key must be of the matching type: an EC key is never
  // used for RS256, and ES256 needs a P-256 key.
  const type = key.asymmetricKeyType;
  const keyFits = alg.ec ? type === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1' : alg.pss ? type === 'rsa' || type === 'rsa-pss' : type === 'rsa';
  if (!keyFits) throw new Error(`jwt: key does not match algorithm ${String(header.alg)}`);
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

  const claims = JSON.parse(b64url(parts[1]).toString('utf8')) as JwtClaims;
  const now = check.now ?? Math.floor(Date.now() / 1000);
  const leeway = check.leewaySec ?? 60;
  if (typeof claims.exp !== 'number' || now > claims.exp + leeway) throw new Error('jwt: expired or no exp');
  if (typeof claims.nbf === 'number' && now + leeway < claims.nbf) throw new Error('jwt: not yet valid');
  if (claims.iss !== check.issuer) throw new Error('jwt: wrong issuer');
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(check.audience)) throw new Error('jwt: wrong audience');
  return claims;
}

/** JWKS fetched over HTTPS and cached. */
export class JwksKeySource implements KeySource {
  private keys = new Map<string, crypto.KeyObject>();
  private fetchedAt = 0;
  private inflight?: Promise<void>;

  constructor(
    private readonly url: string,
    private readonly ttlMs = 10 * 60_000,
    private readonly minRefetchMs = 60_000,
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  /** Loads a key set directly (tests, or a static JWKS file). */
  load(jwks: { keys?: JwkKey[] }): void {
    const next = new Map<string, crypto.KeyObject>();
    for (const k of jwks.keys || []) {
      if (k.use && k.use !== 'sig') continue;
      if (k.kty !== 'RSA' && k.kty !== 'EC') continue;
      // A key the provider pinned to an algorithm this verifier does not accept is never used.
      if (k.alg && !ALGS[k.alg]) continue;
      try {
        const obj = crypto.createPublicKey({ key: k as crypto.JsonWebKey, format: 'jwk' });
        next.set(k.kid || '', obj);
      } catch {
        // skip keys Node cannot read
      }
    }
    this.keys = next;
    this.fetchedAt = Date.now();
  }

  private async refresh(): Promise<void> {
    if (!this.inflight) {
      this.inflight = (async () => {
        try {
          const res = await this.fetchImpl(this.url, { signal: AbortSignal.timeout(5000) });
          if (!res.ok) throw new Error(`JWKS HTTP ${res.status}`);
          this.load((await res.json()) as { keys?: JwkKey[] });
        } finally {
          this.inflight = undefined;
        }
      })();
    }
    return this.inflight;
  }

  async getKey(kid: string | undefined): Promise<crypto.KeyObject | undefined> {
    const age = Date.now() - this.fetchedAt;
    const id = kid || '';
    if (this.fetchedAt === 0 || age > this.ttlMs || (!this.keys.has(id) && age > this.minRefetchMs)) {
      try {
        await this.refresh();
      } catch {
        // keep the cached keys
      }
    }
    if (this.keys.has(id)) return this.keys.get(id);
    // A provider with a single unnamed key
    if (!kid && this.keys.size === 1) return [...this.keys.values()][0];
    return undefined;
  }
}
