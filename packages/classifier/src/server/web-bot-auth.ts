import { KeyObject, createHash, createPublicKey, verify as cryptoVerify } from 'crypto';
import { KnownFacts, getDefaultKnownFacts } from '../facts/known-facts';
import {
  KEY_DIRECTORY_PATH,
  SignatureEvidence,
  SignedRequest,
  checkSignatureWindow,
  prepareWebBotAuth,
} from '../web-bot-auth';

/**
 * Verifies Web Bot Auth signatures (Node only).
 *
 *   1. Parse the headers and build the signature base (pure, ../web-bot-auth.ts).
 *   2. Only for a Signature-Agent origin listed in the known facts: fetch its key
 *      directory over HTTPS, without following redirects, with a timeout and a size
 *      limit. Unlisted origins are never fetched, so a visitor cannot make the server
 *      request an address of its choosing.
 *   3. Find the key whose JWK thumbprint (RFC 7638) equals the keyid, and check the
 *      Ed25519 signature.
 *
 * Directories are cached by their Cache-Control max-age, within limits. Failed fetches
 * are cached briefly so a broken directory does not cost one fetch per request.
 */

export interface DirectoryFetcher {
  (url: string, init: { signal: AbortSignal; redirect: 'error'; headers: Record<string, string> }): Promise<{
    ok: boolean;
    status: number;
    headers: { get(name: string): string | null };
    body?: ReadableStream<Uint8Array> | null;
    text(): Promise<string>;
  }>;
}

export interface WebBotAuthVerifierOptions {
  fetch?: DirectoryFetcher;
  timeoutMs?: number;
  /** Directories larger than this limit are rejected. */
  maxDirectoryBytes?: number;
  /** Cache duration when the directory sends no usable max-age. */
  defaultTtlMs?: number;
  minTtlMs?: number;
  maxTtlMs?: number;
  /** Cache duration for a directory that could not be fetched or parsed. */
  errorTtlMs?: number;
  /** Allowed clock difference for created and expires, in seconds. */
  skewSec?: number;
  /** Maximum nonces stored at once. Set to 0 to disable nonce tracking. */
  nonceCapacity?: number;
  /** Store used for nonces. Default is an in-memory map capped at nonceCapacity entries. */
  nonceStore?: NonceStore;
  now?: () => number;
}

/** Result of recording a nonce: first use, retry of the same event, or replay. */
export type NonceClaim = 'new' | 'same_event' | 'replay';

/**
 * Store for used nonces. Default is in memory per process.
 * Multi-instance servers can inject a shared Redis store.
 * claim() runs only after a signature verifies (DEC-029).
 */
export interface NonceStore {
  claim(key: string, expiresAtMs: number, eventId: string | undefined, nowMs: number): Promise<NonceClaim>;
  clear?(): void;
}

export class MemoryNonceStore implements NonceStore {
  private readonly entries = new Map<string, { expiresAtMs: number; eventId?: string }>();

  constructor(private readonly capacity = 10_000) {}

  async claim(key: string, expiresAtMs: number, eventId: string | undefined, nowMs: number): Promise<NonceClaim> {
    if (this.capacity <= 0) return 'new';
    const hit = this.entries.get(key);
    if (hit && hit.expiresAtMs > nowMs) {
      return eventId && hit.eventId === eventId ? 'same_event' : 'replay';
    }
    if (this.entries.size >= this.capacity) {
      for (const [k, v] of this.entries) if (v.expiresAtMs <= nowMs) this.entries.delete(k);
      while (this.entries.size >= this.capacity) this.entries.delete(this.entries.keys().next().value as string);
    }
    this.entries.set(key, { expiresAtMs, eventId: eventId || undefined });
    return 'new';
  }

  clear(): void {
    this.entries.clear();
  }
}

export interface DirectoryKey {
  thumbprint: string;
  kid?: string;
  key: KeyObject;
  nbf?: number;
  exp?: number;
}

interface CacheEntry {
  keys: DirectoryKey[] | null;
  error?: string;
  expiresAt: number;
}

const ACCEPT = 'application/http-message-signatures-directory+json, application/json;q=0.9';
const MAX_DIRECTORY_CACHE_ENTRIES = 1000;

export class WebBotAuthVerifier {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<CacheEntry>>();
  private cacheGeneration = 0;
  private readonly nonceStore: NonceStore;
  private readonly opts: Required<Omit<WebBotAuthVerifierOptions, 'nonceStore'>>;

  constructor(options: WebBotAuthVerifierOptions = {}) {
    this.nonceStore = options.nonceStore ?? new MemoryNonceStore(options.nonceCapacity ?? 10_000);
    this.opts = {
      fetch: options.fetch || ((url, init) => fetch(url, init)),
      timeoutMs: options.timeoutMs ?? 3000,
      maxDirectoryBytes: options.maxDirectoryBytes ?? 64 * 1024,
      defaultTtlMs: options.defaultTtlMs ?? 60 * 60 * 1000,
      minTtlMs: options.minTtlMs ?? 60 * 1000,
      maxTtlMs: options.maxTtlMs ?? 24 * 60 * 60 * 1000,
      errorTtlMs: options.errorTtlMs ?? 5 * 60 * 1000,
      skewSec: options.skewSec ?? 60,
      nonceCapacity: options.nonceCapacity ?? 10_000,
      now: options.now || Date.now,
    };
  }

  /**
   * Return undefined when the request carries no Web Bot Auth signature.
   * atMs sets the verification timestamp in milliseconds and defaults to now.
   */
  async verify(req: SignedRequest & { atMs?: number }, facts: KnownFacts = getDefaultKnownFacts()): Promise<SignatureEvidence | undefined> {
    const prepared = prepareWebBotAuth(req);
    if (!prepared.ok) {
      if (prepared.status === 'not_signed') return undefined;
      return { status: prepared.status, agent: prepared.agent, reason: prepared.reason };
    }
    const sig = prepared.sig;
    const base = { agent: sig.agent, keyid: sig.keyid };

    if (!facts.signatureAgent(sig.agent)) return { ...base, status: 'unlisted_agent' };
    if (sig.alg !== undefined && sig.alg.toLowerCase() !== 'ed25519') return { ...base, status: 'unsupported', reason: `alg_${sig.alg}` };

    const atSec = Math.floor((req.atMs ?? this.opts.now()) / 1000);
    const window = checkSignatureWindow(sig, atSec, this.opts.skewSec);
    if (window !== 'ok') return { ...base, status: window === 'no_expiry' || window === 'too_long' ? 'malformed' : 'expired', reason: window };

    const dir = await this.directory(sig.agent);
    if (!dir.keys) return { ...base, status: 'error', reason: dir.error };

    const key = dir.keys.find(
      (k) =>
        (k.thumbprint === sig.keyid || k.kid === sig.keyid) &&
        (k.nbf === undefined || k.nbf <= atSec + this.opts.skewSec) &&
        (k.exp === undefined || k.exp >= atSec - this.opts.skewSec)
    );
    if (!key) return { ...base, status: 'unknown_key' };

    let ok = false;
    try {
      ok = cryptoVerify(null, Buffer.from(sig.base, 'utf8'), key.key, Buffer.from(sig.signature, 'base64'));
    } catch {
      ok = false;
    }
    if (!ok) return { ...base, status: 'invalid' };
    if (sig.nonce !== undefined) {
      const nonceState = await this.checkNonce(sig.agent, sig.keyid, sig.nonce, req.eventId, sig.expires ?? atSec, atSec);
      if (nonceState === 'replay') return { ...base, status: 'replayed', reason: 'nonce_reused' };
      if (nonceState === 'error') return { ...base, status: 'error', reason: 'nonce_store_error' };
    }
    return sig.nonce === undefined
      ? { ...base, status: 'verified', reason: 'no_nonce' }
      : { ...base, status: 'verified' };
  }

  /**
   * Check whether a nonce was already used by a different event inside its window.
   * Runs only after signature verification so forged requests cannot fill the table.
   * Fails closed on store errors so replay failures cannot produce verified status.
   */
  private async checkNonce(
    agent: string,
    keyid: string,
    nonce: string,
    eventId: string | undefined,
    expiresSec: number,
    atSec: number
  ): Promise<'ok' | 'replay' | 'error'> {
    const nowMs = this.opts.now();
    const key = `${agent}\n${keyid}\n${nonce}`;
    const expiresAtMs = Math.max(expiresSec, atSec) * 1000 + this.opts.skewSec * 1000;
    try {
      return (await this.nonceStore.claim(key, expiresAtMs, eventId, nowMs)) === 'replay' ? 'replay' : 'ok';
    } catch {
      return 'error';
    }
  }

  /** Drop cached directories and clear nonces. */
  clear(): void {
    this.cacheGeneration++;
    this.cache.clear();
    this.nonceStore.clear?.();
  }

  private async directory(origin: string): Promise<CacheEntry> {
    const hit = this.cache.get(origin);
    if (hit && hit.expiresAt > this.opts.now()) return hit;
    const pending = this.inFlight.get(origin);
    if (pending) return pending;
    const gen = this.cacheGeneration;
    const p = this.fetchDirectory(origin).finally(() => this.inFlight.delete(origin));
    this.inFlight.set(origin, p);
    const entry = await p;
    if (gen === this.cacheGeneration) {
      if (!this.cache.has(origin) && this.cache.size >= MAX_DIRECTORY_CACHE_ENTRIES) {
        const oldest = this.cache.keys().next().value;
        if (oldest !== undefined) this.cache.delete(oldest);
      }
      this.cache.set(origin, entry);
    }
    return entry;
  }

  private async readBodyLimited(res: Awaited<ReturnType<DirectoryFetcher>>): Promise<string | null> {
    const maxBytes = this.opts.maxDirectoryBytes;
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
      return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8');
    }
    const text = await res.text();
    return Buffer.byteLength(text) > maxBytes ? null : text;
  }

  private async fetchDirectory(origin: string): Promise<CacheEntry> {
    const now = this.opts.now();
    const fail = (error: string): CacheEntry => ({ keys: null, error, expiresAt: now + this.opts.errorTtlMs });
    let res: Awaited<ReturnType<DirectoryFetcher>>;
    try {
      res = await this.opts.fetch(origin + KEY_DIRECTORY_PATH, {
        signal: AbortSignal.timeout(this.opts.timeoutMs),
        redirect: 'error',
        headers: { accept: ACCEPT },
      });
    } catch (err) {
      return fail(err instanceof Error && err.name === 'TimeoutError' ? 'directory_timeout' : 'directory_unreachable');
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return fail(`directory_http_${res.status}`);
    }
    const length = Number(res.headers.get('content-length') || 0);
    if (length > this.opts.maxDirectoryBytes) {
      await res.body?.cancel().catch(() => {});
      return fail('directory_too_large');
    }
    let body: string | null;
    try {
      body = await this.readBodyLimited(res);
    } catch {
      return fail('directory_unreadable');
    }
    if (body === null) return fail('directory_too_large');

    const keys = parseDirectory(body);
    if (!keys) return fail('directory_invalid');
    return { keys, expiresAt: now + this.ttl(res.headers.get('cache-control')) };
  }

  private ttl(cacheControl: string | null): number {
    if (cacheControl && /\b(?:no-store|no-cache)\b/i.test(cacheControl)) {
      return this.opts.minTtlMs;
    }
    const m = cacheControl ? /(?:^|,)\s*max-age=(\d{1,9})/i.exec(cacheControl) : null;
    const ms = m ? Number(m[1]) * 1000 : this.opts.defaultTtlMs;
    return Math.min(this.opts.maxTtlMs, Math.max(this.opts.minTtlMs, ms));
  }
}

/** Read Ed25519 keys from a JWK Set key directory. Return null if invalid. */
export function parseDirectory(body: string): DirectoryKey[] | null {
  let doc: unknown;
  try {
    doc = JSON.parse(body);
  } catch {
    return null;
  }
  const list = doc && typeof doc === 'object' ? (doc as { keys?: unknown }).keys : undefined;
  if (!Array.isArray(list)) return null;
  const out: DirectoryKey[] = [];
  for (const k of list.slice(0, 32)) {
    if (!k || typeof k !== 'object') continue;
    const jwk = k as Record<string, unknown>;
    if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || typeof jwk.x !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(jwk.x)) continue;
    try {
      const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: jwk.x }, format: 'jwk' });
      out.push({
        thumbprint: jwkThumbprint(jwk.x),
        kid: typeof jwk.kid === 'string' ? jwk.kid : undefined,
        key,
        nbf: typeof jwk.nbf === 'number' && Number.isFinite(jwk.nbf) ? jwk.nbf : undefined,
        exp: typeof jwk.exp === 'number' && Number.isFinite(jwk.exp) ? jwk.exp : undefined,
      });
    } catch {
      // Skip keys that cannot be imported.
    }
  }
  return out;
}

/** RFC 7638 JWK SHA-256 thumbprint of an Ed25519 public key, base64url. */
export function jwkThumbprint(x: string): string {
  return createHash('sha256').update(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`).digest('base64url');
}
