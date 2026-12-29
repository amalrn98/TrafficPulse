import { ActorFamily, ActorType, TrafficIntent } from '../types';
import { parseIpv4, parseIpv6 } from '../ip-ranges';
import { parseAsn } from './known-facts';
import { httpsOrigin } from '../web-bot-auth';
import { normalizeFingerprint } from '../edge';
import { KnownFactsInput, NetworkKind, ReferralType } from './types';

/**
 * Stored known facts (database rows, admin API input) are untrusted text. This module
 * validates one row at a time and turns valid rows into KnownFactsInput. Invalid rows
 * are rejected with a reason, never applied.
 */

export const KNOWN_FACT_KINDS = [
  'referrer',
  'utm_source',
  'hosting_asn',
  'rdns',
  'vendor_cidr',
  'user_agent_token',
  'ip_cidr',
  'asn',
  'tls_fingerprint',
  'in_app',
  'signature_agent',
] as const;
export type KnownFactKind = (typeof KNOWN_FACT_KINDS)[number];

export interface KnownFactRow {
  kind: string;
  value: string;
  /** JSON object (already parsed) or a JSON string. */
  data: unknown;
  source?: string;
}

const ACTOR_TYPES: ActorType[] = ['human_browser', 'ai_crawler', 'ai_agent', 'search_crawler', 'automation_tool', 'unknown'];
const REFERRAL_TYPES: ReferralType[] = ['ai_answer', 'search', 'social'];
const NETWORK_KINDS: NetworkKind[] = ['cloud', 'hosting', 'vpn_proxy'];
const INTENTS: TrafficIntent[] = ['pre_training', 'rag_inference', 'seo_index', 'data_harvest', 'user_browse', 'automated_probe', 'unknown'];
const FAMILIES: ActorFamily[] = [
  'OpenAI', 'Anthropic', 'Perplexity', 'Google', 'Microsoft', 'ByteDance', 'Meta', 'Cohere', 'Amazon',
  'CommonCrawl', 'Apple', 'Mistral', 'xAI', 'DeepSeek', 'Alibaba', 'Moonshot', 'Baidu', 'Zhipu', 'AutonomousAgent', 'HeadlessBrowser', 'DeveloperTool', 'GenericCrawler',
  'VerifiedHuman', 'Unknown',
];

const HOST_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const NAME_RE = /^[A-Za-z0-9 ._()\-+/]{1,80}$/;
const SOURCE_RE = /^[a-z0-9_.-]{1,40}$/;
/** Android package name: two or more dot-separated parts, each starting with a letter. */
export const ANDROID_PACKAGE_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

export type ParseResult = { ok: true; input: KnownFactsInput; key: string } | { ok: false; error: string };

function fail(error: string): ParseResult {
  return { ok: false, error };
}

function asObject(data: unknown): Record<string, unknown> | null {
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch {
      return null;
    }
  }
  return data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
}

export function isValidCidr(cidr: string): boolean {
  const [ip, prefix, extra] = cidr.trim().split('/');
  if (!ip || prefix === undefined || extra !== undefined || !/^\d{1,3}$/.test(prefix)) return false;
  const p = Number(prefix);
  if (parseIpv4(ip) !== null) return p >= 8 && p <= 32;
  if (parseIpv6(ip) !== null) return p >= 16 && p <= 128;
  return false;
}

function actorFields(d: Record<string, unknown>): { error?: string; actorType?: ActorType; actorName?: string; actorFamily?: ActorFamily; intent?: TrafficIntent } {
  const actorType = d.actorType as ActorType;
  if (!ACTOR_TYPES.includes(actorType)) return { error: `actorType must be one of ${ACTOR_TYPES.join(', ')}` };
  const actorName = typeof d.actorName === 'string' ? d.actorName.trim() : '';
  if (!NAME_RE.test(actorName)) return { error: 'actorName is required (1-80 letters, digits, spaces or ._()-+/)' };
  let actorFamily: ActorFamily | undefined;
  if (d.actorFamily !== undefined) {
    if (!FAMILIES.includes(d.actorFamily as ActorFamily)) return { error: 'unknown actorFamily' };
    actorFamily = d.actorFamily as ActorFamily;
  }
  let intent: TrafficIntent | undefined;
  if (d.intent !== undefined) {
    if (!INTENTS.includes(d.intent as TrafficIntent)) return { error: 'unknown intent' };
    intent = d.intent as TrafficIntent;
  }
  return { actorType, actorName, actorFamily, intent };
}

/**
 * Validates one fact. `key` is the normalised value used for uniqueness.
 * Limits are deliberately strict: a stored fact can change how traffic is labelled, so
 * overly broad facts (a /0 range, a two-letter User-Agent token) are refused.
 */
export function parseKnownFact(row: KnownFactRow): ParseResult {
  const kind = row.kind as KnownFactKind;
  if (!KNOWN_FACT_KINDS.includes(kind)) return fail(`kind must be one of ${KNOWN_FACT_KINDS.join(', ')}`);
  const value = typeof row.value === 'string' ? row.value.trim() : '';
  if (!value || value.length > 200) return fail('value is required (max 200 characters)');
  const d = asObject(row.data ?? {});
  if (!d) return fail('data must be a JSON object');
  const source = typeof row.source === 'string' && SOURCE_RE.test(row.source) ? row.source : 'admin_api';

  switch (kind) {
    case 'referrer':
    case 'utm_source': {
      const type = d.type as ReferralType;
      if (!REFERRAL_TYPES.includes(type)) return fail(`type must be one of ${REFERRAL_TYPES.join(', ')}`);
      const src = typeof d.source === 'string' ? d.source.trim().toLowerCase() : '';
      if (!SOURCE_RE.test(src)) return fail('source is required (lowercase letters, digits, _ . -)');
      const v = value.toLowerCase();
      if (kind === 'referrer') {
        if (!HOST_RE.test(v)) return fail('value must be a hostname, e.g. chat.example.com');
        return { ok: true, key: v, input: { referrers: [{ domain: v, source: src, type: type as 'ai_answer' }] } };
      }
      if (!/^[a-z0-9._-]{1,128}$/.test(v)) return fail('utm_source value may only contain a-z 0-9 . _ -');
      return { ok: true, key: v, input: { utmSources: [{ value: v, source: src, type: type as 'ai_answer' }] } };
    }
    case 'hosting_asn': {
      const asn = parseAsn(value);
      if (asn === null) return fail('value must be an AS number, e.g. 16509 or AS16509');
      const kindValue = d.kind as NetworkKind;
      if (!NETWORK_KINDS.includes(kindValue)) return fail(`kind must be one of ${NETWORK_KINDS.join(', ')}`);
      const org = typeof d.org === 'string' && NAME_RE.test(d.org.trim()) ? d.org.trim() : `AS${asn}`;
      return { ok: true, key: String(asn), input: { hostingAsns: [{ asn, org, kind: kindValue }] } };
    }
    case 'rdns': {
      if (!FAMILIES.includes(d.actorFamily as ActorFamily)) return fail('actorFamily is required');
      const suffixes = Array.isArray(d.suffixes) ? d.suffixes.map((s) => String(s).trim().toLowerCase()) : [];
      if (suffixes.length === 0 || suffixes.length > 50 || suffixes.some((s) => !s.startsWith('.') || !HOST_RE.test(s.slice(1)) || s.split('.').length < 3)) {
        return fail('suffixes must contain 1 to 50 domain suffixes starting with a dot, for example .crawler.example.com');
      }
      if (!NAME_RE.test(value)) return fail('value must be the bot identifier that the rule applies to');
      const rawSourceUrl = typeof d.sourceUrl === 'string' ? d.sourceUrl.trim().slice(0, 300) : '';
      const sourceUrl = /^https?:\/\//i.test(rawSourceUrl) ? rawSourceUrl : '';
      return {
        ok: true,
        key: value.toLowerCase(),
        input: {
          rdns: [{
            actorFamily: d.actorFamily as ActorFamily,
            identifiers: [value],
            suffixes,
            sourceUrl,
          }],
        },
      };
    }
    case 'vendor_cidr': {
      if (!isValidCidr(value)) return fail('value must be a CIDR range (IPv4 /8 to /32, IPv6 /16 to /128)');
      if (!FAMILIES.includes(d.actorFamily as ActorFamily)) return fail('actorFamily is required');
      return { ok: true, key: value, input: { vendorCidrs: { [d.actorFamily as ActorFamily]: [value] } } };
    }
    case 'in_app': {
      const match = d.match;
      if (match !== 'package' && match !== 'ua_token') return fail('match must be package or ua_token');
      const app = typeof d.app === 'string' ? d.app.trim() : '';
      if (!NAME_RE.test(app)) return fail('app is required (1 to 80 letters, digits, spaces, or ._()-+/)');
      if (match === 'package') {
        const v = value.toLowerCase();
        if (!ANDROID_PACKAGE_RE.test(v)) return fail('value must be an Android package name, for example com.example.app');
        return { ok: true, key: `package:${v}`, input: { inApps: [{ match, value: v, app }] } };
      }
      if (value.length < 3 || value.length > 60) return fail('ua_token must be 3 to 60 characters');
      return { ok: true, key: `ua_token:${value.toLowerCase()}`, input: { inApps: [{ match, value, app }] } };
    }
    case 'signature_agent': {
      const origin = httpsOrigin(value);
      if (!origin || origin !== value.replace(/\/+$/, '').toLowerCase()) return fail('value must be an https origin, for example https://agent.example.com');
      const host = new URL(origin).hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
      if (
        host === 'localhost' ||
        host.endsWith('.localhost') ||
        host.endsWith('.local') ||
        host.endsWith('.internal') ||
        parseIpv4(host) !== null ||
        parseIpv6(host) !== null
      ) {
        return fail('signature_agent origin must use a public hostname');
      }
      const a = actorFields(d);
      if (a.error) return fail(a.error);
      if (!a.actorFamily) return fail('actorFamily is required');
      return {
        ok: true,
        key: origin,
        input: { signatureAgents: [{ origin, actorType: a.actorType!, actorName: a.actorName!, actorFamily: a.actorFamily, intent: a.intent, source }] },
      };
    }
    case 'user_agent_token':
    case 'ip_cidr':
    case 'tls_fingerprint':
    case 'asn': {
      const a = actorFields(d);
      if (a.error) return fail(a.error);
      let key = value;
      if (kind === 'user_agent_token') {
        if (value.length < 4 || value.length > 120) return fail('user_agent_token must be 4 to 120 characters');
        key = value.toLowerCase();
      } else if (kind === 'ip_cidr') {
        if (!isValidCidr(value)) return fail('value must be a CIDR range (IPv4 /8 to /32, IPv6 /16 to /128)');
      } else if (kind === 'tls_fingerprint') {
        const fp = normalizeFingerprint(value);
        if (fp === null) return fail('value must be a JA4 fingerprint or a JA3 MD5 hash');
        key = fp;
      } else {
        const asn = parseAsn(value);
        if (asn === null) return fail('value must be an AS number');
        key = String(asn);
      }
      return {
        ok: true,
        key,
        input: {
          identifiers: [{
            kind,
            value: key,
            actorType: a.actorType!,
            actorName: a.actorName!,
            actorFamily: a.actorFamily,
            intent: a.intent,
            source,
          }],
        },
      };
    }
  }
}

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Merge multiple parsed inputs into one input object. */
export function combineFactInputs(inputs: KnownFactsInput[]): KnownFactsInput {
  const vendorCidrs: Partial<Record<ActorFamily, string[]>> = {};
  const out: Required<KnownFactsInput> = { referrers: [], utmSources: [], rdns: [], hostingAsns: [], identifiers: [], vendorCidrs, inApps: [], signatureAgents: [] };
  for (const i of inputs) {
    out.referrers.push(...(i.referrers || []));
    out.utmSources.push(...(i.utmSources || []));
    out.rdns.push(...(i.rdns || []));
    out.hostingAsns.push(...(i.hostingAsns || []));
    out.identifiers.push(...(i.identifiers || []));
    out.inApps.push(...(i.inApps || []));
    out.signatureAgents.push(...(i.signatureAgents || []));
    for (const [fam, cidrs] of Object.entries(i.vendorCidrs || {})) {
      if (UNSAFE_KEYS.has(fam)) continue;
      const k = fam as ActorFamily;
      out.vendorCidrs[k] = [...(out.vendorCidrs[k] || []), ...(cidrs || [])];
    }
  }
  return out;
}
