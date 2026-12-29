import { promises as dnsPromises } from 'dns';
import { isIP } from 'net';
import { KnownFacts, getDefaultKnownFacts } from '../facts/known-facts';
import { parseIpv6 } from '../ip-ranges';

/**
 * Forward-confirmed reverse DNS (FCrDNS), the method Google, Bing, Apple and others
 * document for verifying their crawlers:
 *   1. Reverse lookup: IP -> PTR hostname.
 *   2. The hostname must end in a suffix the operator publishes (e.g. ".googlebot.com").
 *   3. Forward lookup: hostname -> IPs, which must include the original IP.
 * Step 3 matters because whoever controls an IP block controls its PTR records.
 */

export type RdnsStatus = 'verified' | 'failed' | 'not_applicable' | 'error';

export interface RdnsResult {
  status: RdnsStatus;
  hostname?: string;
  /** Why the result is what it is, for the evidence list. */
  reason:
    | 'forward_confirmed'
    | 'no_rule_for_identifier'
    | 'no_ptr_record'
    | 'suffix_mismatch'
    | 'forward_mismatch'
    | 'timeout'
    | 'lookup_error'
    | 'invalid_ip'
    | 'busy';
  cached: boolean;
}

/** DNS functions, injectable for tests. */
export interface DnsResolver {
  reverse(ip: string): Promise<string[]>;
  resolve4(host: string): Promise<string[]>;
  resolve6(host: string): Promise<string[]>;
}

export interface RdnsVerifierOptions {
  resolver?: DnsResolver;
  timeoutMs?: number;
  /** How long a verified result is cached. */
  positiveTtlMs?: number;
  /** How long a failed result is cached. Errors and timeouts are not cached. */
  negativeTtlMs?: number;
  maxCacheEntries?: number;
  /** Maximum lookups in flight at once. Extra requests return status "error" / "busy". */
  maxConcurrent?: number;
  now?: () => number;
}

interface CacheEntry {
  result: Omit<RdnsResult, 'cached'>;
  expiresAt: number;
}

/** System DNS with a per-query timeout and a single try, so slow queries really end. */
function systemResolver(timeoutMs: number): DnsResolver {
  const r = new dnsPromises.Resolver({ timeout: timeoutMs, tries: 1 });
  return {
    reverse: (ip) => r.reverse(ip),
    resolve4: (host) => r.resolve4(host),
    resolve6: (host) => r.resolve6(host),
  };
}

export class RdnsVerifier {
  private readonly resolver: DnsResolver;
  private readonly timeoutMs: number;
  private readonly positiveTtlMs: number;
  private readonly negativeTtlMs: number;
  private readonly maxCacheEntries: number;
  private readonly maxConcurrent: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<Omit<RdnsResult, 'cached'>>>();
  private activeLookups = 0;

  constructor(options: RdnsVerifierOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 300;
    this.resolver = options.resolver || systemResolver(this.timeoutMs);
    this.positiveTtlMs = options.positiveTtlMs ?? 24 * 3600 * 1000;
    this.negativeTtlMs = options.negativeTtlMs ?? 3600 * 1000;
    this.maxCacheEntries = options.maxCacheEntries ?? 50_000;
    this.maxConcurrent = options.maxConcurrent ?? 32;
    this.now = options.now || Date.now;
  }

  /**
   * Verify that ip belongs to the crawler named by identifier (for example Googlebot).
   * Never throws.
   */
  async verify(ip: string | undefined, identifier: string | undefined, facts: KnownFacts = getDefaultKnownFacts()): Promise<RdnsResult> {
    const rule = facts.rdnsRuleFor(identifier);
    if (!rule) return { status: 'not_applicable', reason: 'no_rule_for_identifier', cached: false };
    const cleanIp = ip ? unwrapMappedIpv4(ip.trim()) : '';
    if (!cleanIp || !isIP(cleanIp)) return { status: 'not_applicable', reason: 'invalid_ip', cached: false };

    const key = `${rule.actorFamily}|${rule.suffixes.join(',')}|${normalizeIp(cleanIp)}`;
    const hit = this.cache.get(key);
    if (hit && hit.expiresAt > this.now()) {
      this.cache.delete(key);
      this.cache.set(key, hit);
      return { ...hit.result, cached: true };
    }
    if (hit) this.cache.delete(key);

    let pending = this.inflight.get(key);
    if (!pending) {
      if (this.activeLookups >= this.maxConcurrent) {
        return { status: 'error', reason: 'busy', cached: false };
      }
      this.activeLookups++;
      const raw = this.lookup(cleanIp, rule.suffixes).finally(() => {
        this.activeLookups--;
      });
      pending = this.withTimeout(raw).finally(() => this.inflight.delete(key));
      this.inflight.set(key, pending);
    }

    const result = await pending;
    if (result.status === 'verified' || result.status === 'failed') {
      const ttl = result.status === 'verified' ? this.positiveTtlMs : this.negativeTtlMs;
      if (!this.cache.has(key) && this.cache.size >= this.maxCacheEntries) {
        const oldest = this.cache.keys().next().value;
        if (oldest !== undefined) this.cache.delete(oldest);
      }
      this.cache.set(key, { result, expiresAt: this.now() + ttl });
    }
    return { ...result, cached: false };
  }

  private async lookup(ip: string, suffixes: string[]): Promise<Omit<RdnsResult, 'cached'>> {
    let names: string[];
    try {
      names = await this.resolver.reverse(ip);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === 'ENOTFOUND' || code === 'ENODATA') return { status: 'failed', reason: 'no_ptr_record' };
      return { status: 'error', reason: 'lookup_error' };
    }
    if (!names || names.length === 0) return { status: 'failed', reason: 'no_ptr_record' };

    const candidates = names
      .map((n) => n.toLowerCase().replace(/\.$/, ''))
      .filter((n) => suffixes.some((s) => n.endsWith(s.toLowerCase())))
      .slice(0, 16);
    if (candidates.length === 0) return { status: 'failed', reason: 'suffix_mismatch', hostname: names[0] };

    const wantV6 = isIP(ip) === 6;
    const target = normalizeIp(ip);
    for (const host of candidates) {
      let addrs: string[];
      try {
        addrs = wantV6 ? await this.resolver.resolve6(host) : await this.resolver.resolve4(host);
      } catch (err) {
        const code = (err as { code?: string })?.code;
        if (code === 'ENOTFOUND' || code === 'ENODATA') continue;
        return { status: 'error', reason: 'lookup_error', hostname: host };
      }
      if (addrs.some((a) => normalizeIp(unwrapMappedIpv4(a)) === target)) {
        return { status: 'verified', reason: 'forward_confirmed', hostname: host };
      }
    }
    return { status: 'failed', reason: 'forward_mismatch', hostname: candidates[0] };
  }

  private withTimeout(p: Promise<Omit<RdnsResult, 'cached'>>): Promise<Omit<RdnsResult, 'cached'>> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ status: 'error', reason: 'timeout' }), this.timeoutMs);
      p.then(
        (r) => {
          clearTimeout(timer);
          resolve(r);
        },
        () => {
          clearTimeout(timer);
          resolve({ status: 'error', reason: 'lookup_error' });
        }
      );
    });
  }
}

function unwrapMappedIpv4(ip: string): string {
  const mapped = ip.trim().match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  return mapped ? mapped[1] : ip.trim();
}

function normalizeIp(ip: string): string {
  const clean = unwrapMappedIpv4(ip);
  if (isIP(clean) === 6) {
    const v = parseIpv6(clean);
    return v === null ? clean.toLowerCase() : `v6:${v.toString(16)}`;
  }
  return clean;
}
