import { ActorFamily } from '../types';
import { normalizeFingerprint } from '../edge';
import { BOT_RULES, BotRule } from '../signatures';
import { VERIFIED_NETWORKS, matchIpToCidrs } from '../ip-ranges';
import {
  DEFAULT_HOSTING_ASNS,
  DEFAULT_IN_APPS,
  DEFAULT_RDNS,
  DEFAULT_SIGNATURE_AGENTS,
  DEFAULT_REFERRERS,
  DEFAULT_UTM_SOURCES,
} from './defaults';
import {
  ApprovedIdentifierFact,
  HostingAsnFact,
  InAppFact,
  KnownFactsInput,
  RdnsFact,
  ReferrerFact,
  SignatureAgentFact,
  UtmFact,
} from './types';

const MAX_TOKEN_LENGTH = 200;

/**
 * An immutable, indexed set of known facts used by the classifier.
 *
 * Build one with KnownFacts.defaults() (bundled data only) or merge database facts on
 * top with defaults().merge(input). The classifier only reads from it, so a server can
 * swap in a new snapshot at any time without locking.
 */
export class KnownFacts {
  readonly botRules: readonly BotRule[];
  readonly referrers: readonly ReferrerFact[];
  readonly rdns: readonly RdnsFact[];
  readonly identifiers: readonly ApprovedIdentifierFact[];
  readonly vendorCidrs: Readonly<Partial<Record<ActorFamily, readonly string[]>>>;
  readonly inApps: readonly InAppFact[];
  readonly signatureAgents: readonly SignatureAgentFact[];

  private readonly referrerByHost: Map<string, ReferrerFact>;
  private readonly utmByValue: Map<string, UtmFact>;
  private readonly hostingByAsn: Map<number, HostingAsnFact>;
  private readonly rdnsByIdentifier: Map<string, RdnsFact>;
  private readonly uaTokens: ApprovedIdentifierFact[];
  private readonly cidrIdentifiers: ApprovedIdentifierFact[];
  private readonly asnIdentifiers: Map<number, ApprovedIdentifierFact>;
  private readonly fingerprintIdentifiers: Map<string, ApprovedIdentifierFact>;
  private readonly inAppByPackage: Map<string, InAppFact>;
  private readonly inAppTokens: InAppFact[];
  private readonly signatureAgentByOrigin: Map<string, SignatureAgentFact>;

  private constructor(
    private readonly input: Required<KnownFactsInput>,
    botRules: BotRule[]
  ) {
    this.botRules = botRules;
    this.referrers = input.referrers;
    this.rdns = input.rdns;
    this.identifiers = input.identifiers;
    this.vendorCidrs = input.vendorCidrs;
    this.inApps = input.inApps;
    this.signatureAgents = input.signatureAgents;

    this.signatureAgentByOrigin = new Map();
    for (const f of input.signatureAgents) this.signatureAgentByOrigin.set(f.origin.toLowerCase(), f);

    this.inAppByPackage = new Map();
    this.inAppTokens = [];
    for (const f of input.inApps) {
      const v = f.value.trim().toLowerCase();
      if (f.match === 'package') this.inAppByPackage.set(v, f);
      else if (v.length >= 3 && v.length <= 60) this.inAppTokens.push({ ...f, value: v });
    }

    this.referrerByHost = new Map();
    for (const r of input.referrers) this.referrerByHost.set(normalizeHost(r.domain), r);

    this.utmByValue = new Map();
    for (const u of input.utmSources) this.utmByValue.set(u.value.trim().toLowerCase(), u);

    this.hostingByAsn = new Map();
    for (const h of input.hostingAsns) this.hostingByAsn.set(h.asn, h);

    this.rdnsByIdentifier = new Map();
    for (const rule of input.rdns) {
      for (const id of rule.identifiers) this.rdnsByIdentifier.set(id.toLowerCase(), rule);
    }

    this.uaTokens = [];
    this.cidrIdentifiers = [];
    this.asnIdentifiers = new Map();
    this.fingerprintIdentifiers = new Map();
    for (const f of input.identifiers) {
      if (f.kind === 'user_agent_token') {
        const token = f.value.trim().toLowerCase();
        if (token.length >= 3 && token.length <= MAX_TOKEN_LENGTH) this.uaTokens.push({ ...f, value: token });
      } else if (f.kind === 'ip_cidr') {
        this.cidrIdentifiers.push(f);
      } else if (f.kind === 'asn') {
        const asn = parseAsn(f.value);
        if (asn !== null) this.asnIdentifiers.set(asn, f);
      } else if (f.kind === 'tls_fingerprint') {
        const fp = normalizeFingerprint(f.value);
        if (fp) this.fingerprintIdentifiers.set(fp, { ...f, value: fp });
      }
    }
  }

  /** Bundled facts only. */
  static defaults(): KnownFacts {
    return new KnownFacts(
      {
        referrers: [...DEFAULT_REFERRERS],
        utmSources: [...DEFAULT_UTM_SOURCES],
        rdns: [...DEFAULT_RDNS],
        hostingAsns: [...DEFAULT_HOSTING_ASNS],
        identifiers: [],
        vendorCidrs: {},
        inApps: [...DEFAULT_IN_APPS],
        signatureAgents: [...DEFAULT_SIGNATURE_AGENTS],
      },
      [...BOT_RULES]
    );
  }

  /**
   * Returns a new snapshot with extra facts added. Later facts override earlier ones
   * with the same key (referrer domain, utm value, ASN or rDNS identifier).
   */
  merge(extra: KnownFactsInput): KnownFacts {
    const vendorCidrs: Partial<Record<ActorFamily, string[]>> = {};
    for (const [family, cidrs] of Object.entries(this.input.vendorCidrs)) {
      vendorCidrs[family as ActorFamily] = [...(cidrs || [])];
    }
    for (const [family, cidrs] of Object.entries(extra.vendorCidrs || {})) {
      const key = family as ActorFamily;
      vendorCidrs[key] = [...(vendorCidrs[key] || []), ...(cidrs || [])];
    }
    return new KnownFacts(
      {
        referrers: [...this.input.referrers, ...(extra.referrers || [])],
        utmSources: [...this.input.utmSources, ...(extra.utmSources || [])],
        rdns: [...this.input.rdns, ...(extra.rdns || [])],
        hostingAsns: [...this.input.hostingAsns, ...(extra.hostingAsns || [])],
        identifiers: [...this.input.identifiers, ...(extra.identifiers || [])],
        vendorCidrs,
        inApps: [...this.input.inApps, ...(extra.inApps || [])],
        signatureAgents: [...this.input.signatureAgents, ...(extra.signatureAgents || [])],
      },
      [...this.botRules]
    );
  }

  /** The Web Bot Auth agent for a Signature-Agent origin, if it is known. */
  signatureAgent(origin: string | undefined): SignatureAgentFact | undefined {
    return origin ? this.signatureAgentByOrigin.get(origin.toLowerCase()) : undefined;
  }

  /** Finds the referrer fact for a hostname, checking parent domains too. */
  referrerForHost(host: string): ReferrerFact | undefined {
    let h = normalizeHost(host);
    while (h) {
      const hit = this.referrerByHost.get(h);
      if (hit) return hit;
      const dot = h.indexOf('.');
      if (dot === -1) return undefined;
      h = h.slice(dot + 1);
      if (!h.includes('.')) return undefined; // never match a bare TLD
    }
    return undefined;
  }

  /** The app an Android package name (X-Requested-With) belongs to. */
  inAppForPackage(pkg: string | undefined): InAppFact | undefined {
    return pkg ? this.inAppByPackage.get(pkg.trim().toLowerCase()) : undefined;
  }

  /** The app whose in-app browser token appears in the User-Agent. */
  inAppForUserAgent(ua: string): InAppFact | undefined {
    if (!ua) return undefined;
    const lower = ua.toLowerCase();
    return this.inAppTokens.find((f) => lower.includes(f.value));
  }

  utmFact(value: string): UtmFact | undefined {
    return this.utmByValue.get(value.trim().toLowerCase());
  }

  hostingAsn(asn: number | undefined): HostingAsnFact | undefined {
    return asn === undefined ? undefined : this.hostingByAsn.get(asn);
  }

  rdnsRuleFor(identifier: string | undefined): RdnsFact | undefined {
    return identifier ? this.rdnsByIdentifier.get(identifier.toLowerCase()) : undefined;
  }

  /**
   * Checks the bundled vendor IP ranges plus any ranges added at runtime.
   */
  matchVendorRange(ip: string | undefined, family: ActorFamily): { matches: boolean; matchedCidr?: string; matchedList?: string; published: boolean } {
    const info = VERIFIED_NETWORKS[family];
    const bundled = info?.cidrs || [];
    const extra = this.vendorCidrs[family] || [];
    const all = extra.length ? [...bundled, ...extra] : bundled;
    if (!ip || all.length === 0) return { matches: false, published: all.length > 0 };
    const res = matchIpToCidrs(ip, all);
    // Name the published list the address is in, when the family publishes several. The match
    // itself is family wide: every list is the vendor's own address space.
    let matchedList: string | undefined;
    if (res.matches && res.matchedCidr && info?.lists) {
      matchedList = Object.entries(info.lists).find(([, l]) => l.cidrs.includes(res.matchedCidr as string))?.[0];
    }
    return { ...res, ...(matchedList ? { matchedList } : {}), published: true };
  }

  /**
   * Finds which vendor's published range contains this IP, if any. Used to spot
   * undeclared traffic from an AI vendor's network (for example a browser-based agent
   * that sends a normal Chrome User-Agent).
   */
  vendorFamilyForIp(ip: string | undefined): { family: ActorFamily; matchedCidr: string } | undefined {
    if (!ip) return undefined;
    const families = new Set<ActorFamily>([
      ...(Object.values(VERIFIED_NETWORKS).map((n) => n.actorFamily) as ActorFamily[]),
      ...(Object.keys(this.vendorCidrs) as ActorFamily[]),
    ]);
    for (const family of families) {
      const m = this.matchVendorRange(ip, family);
      if (m.matches && m.matchedCidr) return { family, matchedCidr: m.matchedCidr };
    }
    return undefined;
  }

  /** Approved identifiers that match this request, most specific kind first. */
  matchIdentifiers(ua: string, ip: string | undefined, asn: number | undefined, fingerprints?: Array<string | undefined>): ApprovedIdentifierFact[] {
    const hits: ApprovedIdentifierFact[] = [];
    if (ip) {
      for (const f of this.cidrIdentifiers) {
        if (matchIpToCidrs(ip, [f.value]).matches) hits.push(f);
      }
    }
    if (ua) {
      const lower = ua.toLowerCase();
      for (const f of this.uaTokens) {
        if (lower.includes(f.value)) hits.push(f);
      }
    }
    if (asn !== undefined) {
      const f = this.asnIdentifiers.get(asn);
      if (f) hits.push(f);
    }
    if (fingerprints) {
      for (const fp of fingerprints) {
        const f = fp ? this.fingerprintIdentifiers.get(fp) : undefined;
        if (f) hits.push(f);
      }
    }
    return hits;
  }
}

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
}

export function parseAsn(value: string | number): number | null {
  const n = typeof value === 'number' ? value : Number(String(value).trim().replace(/^as/i, ''));
  return Number.isInteger(n) && n > 0 && n < 4294967296 ? n : null;
}

let defaultFacts: KnownFacts | undefined;

/** Shared default snapshot (built once). */
export function getDefaultKnownFacts(): KnownFacts {
  if (!defaultFacts) defaultFacts = KnownFacts.defaults();
  return defaultFacts;
}
