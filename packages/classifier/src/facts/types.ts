import { ActorFamily, ActorType, TrafficIntent } from '../types';
import type { VendorMode } from './vendors';

/**
 * Known facts are the data Layer 1 (fast path) checks first: User-Agent tokens, vendor
 * IP ranges, reverse-DNS suffixes, referrer domains, hosting networks and identifiers a
 * person approved in the review queue.
 *
 * Bundled defaults ship with the package. The server merges facts stored in its database
 * on top, so new facts take effect without a code release.
 */

export type ReferralType = 'ai_answer' | 'search' | 'social' | 'other' | 'direct';

/** A referrer hostname (matched as an exact host or a parent domain). */
export interface ReferrerFact {
  domain: string;
  source: string;
  type: Exclude<ReferralType, 'direct' | 'other'>;
}

/** A utm_source value that identifies a traffic source. */
export interface UtmFact {
  value: string;
  source: string;
  type: Exclude<ReferralType, 'direct' | 'other'>;
}

/**
 * Forward-confirmed reverse DNS rule: a crawler identity is confirmed when the PTR name
 * of the IP ends in one of the suffixes and that name resolves back to the same IP.
 */
export interface RdnsFact {
  actorFamily: ActorFamily;
  /** Bot identifiers (from signatures) this rule can confirm. */
  identifiers: string[];
  /** Hostname suffixes, each starting with a dot, e.g. ".googlebot.com". */
  suffixes: string[];
  sourceUrl: string;
}

export type NetworkKind = 'cloud' | 'hosting' | 'vpn_proxy';

/** An autonomous system known to host servers rather than home or mobile users. */
export interface HostingAsnFact {
  asn: number;
  org: string;
  kind: NetworkKind;
}

export type IdentifierKind = 'user_agent_token' | 'ip_cidr' | 'asn' | 'tls_fingerprint';

/**
 * An identifier labelled by a person (review queue or admin API).
 * user_agent_token is a case-insensitive substring, never a regular expression,
 * so stored facts cannot cause slow pattern matching.
 */
export interface ApprovedIdentifierFact {
  kind: IdentifierKind;
  value: string;
  actorType: ActorType;
  actorName: string;
  actorFamily?: ActorFamily;
  intent?: TrafficIntent;
  /** Where the fact came from, e.g. "review_queue" or "admin_api". */
  source: string;
}

/**
 * An app whose in-app browser can be recognised. `package` matches the Android package
 * name in X-Requested-With (sent by some Android WebViews). `ua_token` is a
 * case-insensitive substring of the User-Agent, e.g. "FBAV/" or "Instagram".
 */
export interface InAppFact {
  match: 'package' | 'ua_token';
  value: string;
  /** App name shown on the dashboard, e.g. "ChatGPT". */
  app: string;
}

/**
 * An agent that signs requests with Web Bot Auth. `origin` is the Signature-Agent
 * origin. The server fetches its key directory only for origins listed here.
 */
export interface SignatureAgentFact {
  origin: string;
  actorType: ActorType;
  actorName: string;
  actorFamily: ActorFamily;
  intent?: TrafficIntent;
  /** Vendor registry id and mode, when the agent comes from the registry. */
  vendorId?: string;
  mode?: VendorMode;
  source: string;
}

/** Input used to build a known-facts snapshot. Every field is optional. */
export interface KnownFactsInput {
  referrers?: ReferrerFact[];
  utmSources?: UtmFact[];
  rdns?: RdnsFact[];
  hostingAsns?: HostingAsnFact[];
  identifiers?: ApprovedIdentifierFact[];
  /** Extra vendor CIDRs keyed by actor family, added to the bundled ranges. */
  vendorCidrs?: Partial<Record<ActorFamily, string[]>>;
  inApps?: InAppFact[];
  signatureAgents?: SignatureAgentFact[];
}
