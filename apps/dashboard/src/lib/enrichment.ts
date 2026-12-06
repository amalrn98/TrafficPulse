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
 *   - forward-confirmed reverse DNS for crawlers that publish it
 *   - referral source (AI answer, search, social, other, direct)
 *   - Web Bot Auth signatures, for Signature-Agent origins in the known facts
 * None of these block on the network for long: the ASN table is in memory, and reverse
 * DNS has a short timeout and a cache.
 */

const ASN_DB_PATH = resolve(process.env.ASN_DB_PATH || 'data/asn/ip2asn-combined.tsv.gz');
const ASN_DB_URL = process.env.ASN_DB_URL || 'https://iptoasn.com/data/ip2asn-combined.tsv.gz';
const ASN_CHECK_INTERVAL_MS = 10 * 60 * 1000;

class AsnHolder {
  private db: AsnDatabase | null = null;
  private loadedMtime = 0;
  private lastCheck = 0;
  private loading = false;
  private downloadAttempted = false;

  /** Returns the loaded table, or null while it is missing or still loading. */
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
      logger.warn('ASN table could not be read; datacenter detection is off', { path: ASN_DB_PATH });
    }
  }

  private shouldDownload(): boolean {
    if (this.downloadAttempted) return false;
    if (process.env.NODE_ENV === 'test') return false;
    return (process.env.ASN_DB_AUTO_DOWNLOAD ?? 'true') !== 'false';
  }

  private async download(): Promise<void> {
    this.downloadAttempted = true;
    try {
      logger.info('Downloading ASN table (first start)', { url: ASN_DB_URL });
      const res = await fetch(ASN_DB_URL, { signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const gz = Buffer.from(await res.arrayBuffer());
      gunzipSync(gz); // validate before writing
      mkdirSync(dirname(ASN_DB_PATH), { recursive: true });
      writeFileSync(`${ASN_DB_PATH}.tmp`, gz);
      renameSync(`${ASN_DB_PATH}.tmp`, ASN_DB_PATH);
    } catch (err) {
      logger.warn('ASN table download failed; datacenter detection is off until the file is present', {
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
    // With REDIS_URL set, nonces are shared between instances (DEC-035); set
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
   * requested. Only these can carry a Web Bot Auth signature; headers of the browser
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
