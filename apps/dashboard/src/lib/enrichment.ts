import { randomUUID } from 'crypto';
import { existsSync, mkdirSync, renameSync, statSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { gunzipSync } from 'zlib';
import { KnownFacts, RequestEnrichment, detectReferral, ReferralInfo, EdgeEvidence } from '@trafficpulse/classifier';
import { AsnDatabase, describeNetwork, NetworkInfo, RdnsVerifier, WebBotAuthVerifier } from '@trafficpulse/classifier/server';
import { logger } from './logger';
import { RedisNonceStore } from './redis-nonce-store';

/**
 * Server-side lookups that run before classification (Layer 2 inputs):
 *   - ASN and network type from the offline iptoasn.com table
 *   - forward-confirmed reverse DNS for supported crawlers
 *   - referral source (AI answer, search, social, other, or direct)
 *   - Web Bot Auth signatures for Signature-Agent origins in known facts
 */

const ASN_DB_PATH = resolve(process.env.ASN_DB_PATH || 'data/asn/ip2asn-combined.tsv.gz');
const ASN_DB_URL = process.env.ASN_DB_URL || 'https://iptoasn.com/data/ip2asn-combined.tsv.gz';
const ASN_CHECK_INTERVAL_MS = 10 * 60 * 1000;
const ASN_RETRY_INTERVAL_MS = 10 * 60 * 1000;
const MAX_ASN_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const MAX_ASN_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;

class AsnHolder {
  private db: AsnDatabase | null = null;
  private loadedMtime = 0;
  private lastCheck = 0;
  private lastDownloadAttempt = 0;
  private loading = false;

  /** Return the loaded table, or null while missing or still loading. */
  get(): AsnDatabase | null {
    const now = Date.now();
    if (!this.loading && now - this.lastCheck > (this.db ? ASN_CHECK_INTERVAL_MS : 30_000)) {
      this.lastCheck = now;
      this.loading = true;
      setImmediate(() => {
        this.check().finally(() => {
          this.loading = false;
        });
      });
    }
    return this.db;
  }

  private async check(): Promise<void> {
    if (!existsSync(ASN_DB_PATH)) {
      if (this.shouldDownload()) await this.download();
      if (!existsSync(ASN_DB_PATH)) return;
    }
    const mtime = statSync(ASN_DB_PATH).mtimeMs;
    if (mtime === this.loadedMtime) return;
    const started = Date.now();
    const db = AsnDatabase.loadFile(ASN_DB_PATH);
    if (db && db.size > 0) {
      this.db = db;
      this.loadedMtime = mtime;
      logger.info('ASN table loaded', { path: ASN_DB_PATH, ranges: db.size, ms: Date.now() - started });
    } else {
      logger.warn('ASN table could not be read. Data centre detection is off.', { path: ASN_DB_PATH });
    }
  }

  private shouldDownload(): boolean {
    if (Date.now() - this.lastDownloadAttempt < ASN_RETRY_INTERVAL_MS) return false;
    if (process.env.NODE_ENV === 'test') return false;
    return (process.env.ASN_DB_AUTO_DOWNLOAD ?? 'true') !== 'false';
  }

  private async download(): Promise<void> {
    this.lastDownloadAttempt = Date.now();
    try {
      const parsed = new URL(ASN_DB_URL);
      const allowHttp = process.env.NODE_ENV !== 'production' || process.env.ASN_DB_ALLOW_HTTP === 'true';
      if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && allowHttp)) {
        throw new Error('ASN_DB_URL must use https');
      }
      logger.info('Downloading ASN table', { url: parsed.toString() });
      const res = await fetch(parsed.toString(), { redirect: 'error', signal: AbortSignal.timeout(60_000) });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`HTTP ${res.status}`);
      }
      const len = Number(res.headers.get('content-length') || 0);
      if (len > MAX_ASN_DOWNLOAD_BYTES) {
        await res.body?.cancel().catch(() => {});
        throw new Error('ASN download exceeds size limit');
      }
      if (!res.body) throw new Error('empty ASN download body');
      const reader = res.body.getReader();
      const chunks: Buffer[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_ASN_DOWNLOAD_BYTES) {
          await reader.cancel().catch(() => {});
          throw new Error('ASN download exceeds size limit');
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
      const gz = Buffer.concat(chunks);
      gunzipSync(gz, { maxOutputLength: MAX_ASN_UNCOMPRESSED_BYTES });
      mkdirSync(dirname(ASN_DB_PATH), { recursive: true });
      const tmp = `${ASN_DB_PATH}.${process.pid}.${randomUUID()}.tmp`;
      writeFileSync(tmp, gz);
      renameSync(tmp, ASN_DB_PATH);
    } catch (err) {
      logger.warn('ASN table download failed. Data centre detection stays off until retry or manual refresh.', {
        error: err instanceof Error ? err.message : String(err),
        hint: 'Run: node scripts/refresh-asn-db.mjs',
      });
    }
  }
}

const g = globalThis as unknown as { __tpAsn?: AsnHolder; __tpRdns?: RdnsVerifier; __tpWba?: WebBotAuthVerifier };
export const asnHolder = g.__tpAsn ?? new AsnHolder();
export const rdnsVerifier =
  g.__tpRdns ?? new RdnsVerifier({ timeoutMs: Number(process.env.RDNS_TIMEOUT_MS || 300) });
export const webBotAuthVerifier =
  g.__tpWba ??
  new WebBotAuthVerifier({
    timeoutMs: Number(process.env.WEB_BOT_AUTH_TIMEOUT_MS || 3000),
    nonceCapacity: Number(process.env.WEB_BOT_AUTH_NONCE_CAPACITY ?? 10000),
    // With REDIS_URL set, nonces are shared between instances (DEC-035). Set
    // WEB_BOT_AUTH_NONCE_STORE=memory to keep them per process anyway.
    nonceStore:
      process.env.REDIS_URL && process.env.WEB_BOT_AUTH_NONCE_STORE !== 'memory' && Number(process.env.WEB_BOT_AUTH_NONCE_CAPACITY ?? 10000) > 0
        ? new RedisNonceStore(process.env.REDIS_URL, undefined, Number(process.env.WEB_BOT_AUTH_NONCE_CAPACITY ?? 10000))
        : undefined,
  });
if (process.env.NODE_ENV !== 'production') {
  g.__tpAsn = asnHolder;
  g.__tpRdns = rdnsVerifier;
  g.__tpWba = webBotAuthVerifier;
}

export interface EnrichmentResult {
  enrichment: RequestEnrichment;
  network: NetworkInfo;
  referral: ReferralInfo;
}

export async function enrichRequest(args: {
  userAgent: string;
  ip?: string;
  referer?: string;
  utmSource?: string;
  siteHost?: string;
  /** X-Requested-With of the visitor's request (Android WebView app package). */
  appPackage?: string;
  /**
   * Visitor headers forwarded by a server-side integration, with the host the visitor
   * requested. Only these can carry a Web Bot Auth signature. Headers of the browser
   * sensor's own request belong to the sensor, not the visitor.
   */
  signed?: { headers?: Record<string, string>; authority?: string; method?: string; path?: string; atMs?: number; eventId?: string };
  facts: KnownFacts;
  /** Edge fingerprints from a CDN connector, already parsed (only for authenticated callers). */
  edge?: EdgeEvidence;
}): Promise<EnrichmentResult> {
  const { facts } = args;
  const network = describeNetwork(args.ip, asnHolder.get(), facts);
  const referral = detectReferral(
    { referer: args.referer, utmSource: args.utmSource, siteHost: args.siteHost, appPackage: args.appPackage },
    facts
  );

  // Reverse DNS only for declared crawlers that publish it, and only when the IP is not
  // already confirmed by the vendor's published ranges.
  let rdns: RequestEnrichment['rdns'];
  const rule = args.userAgent ? facts.botRules.find((r) => r.pattern.test(args.userAgent)) : undefined;
  if (rule && args.ip && process.env.RDNS_ENABLED !== 'false' && facts.rdnsRuleFor(rule.identifier)) {
    if (!facts.matchVendorRange(args.ip, rule.actorFamily).matches) {
      const r = await rdnsVerifier.verify(args.ip, rule.identifier, facts);
      rdns = { status: r.status, hostname: r.hostname, reason: r.reason };
    }
  }

  // Web Bot Auth: only directories of known agents are fetched (see WebBotAuthVerifier).
  let signature: RequestEnrichment['signature'];
  if (args.signed?.headers && process.env.WEB_BOT_AUTH_ENABLED !== 'false') {
    signature = await webBotAuthVerifier.verify(args.signed, facts);
  }

  return {
    enrichment: {
      network: { networkType: network.networkType, asn: network.asn, org: network.org, basis: network.basis },
      rdns,
      referral: { type: referral.type, source: referral.source },
      signature,
      edge: args.edge,
    },
    network,
    referral,
  };
}
