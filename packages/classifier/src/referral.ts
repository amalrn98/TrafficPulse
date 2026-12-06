import { KnownFacts, getDefaultKnownFacts } from './facts/known-facts';
import { ReferralType } from './facts/types';
import { appPackageFrom } from './client-environment';

export interface ReferralInfo {
  type: ReferralType;
  /** Normalized source name, e.g. "chatgpt" or "google". Absent for direct traffic. */
  source?: string;
  /** What produced the result. */
  via: 'utm_source' | 'referrer' | 'app_package' | 'none';
  /** Referrer hostname, kept for "other" referrals. */
  host?: string;
}

export interface ReferralInput {
  referer?: string;
  utmSource?: string;
  /** Hostname of the site itself, so internal navigation is not counted as a referral. */
  siteHost?: string;
  /**
   * Android package of the app whose WebView opened the page (X-Requested-With). Used
   * only when there is no utm_source match and no referrer: WebViews often send neither.
   */
  appPackage?: string;
}

/**
 * Works out where a visit came from: an AI answer, a search engine, social media,
 * another site, or nowhere (direct).
 *
 * utm_source is checked first, because AI products add it to links while some of them
 * send no Referer at all. The referrer is then matched against known domains.
 */
export function detectReferral(input: ReferralInput, facts: KnownFacts = getDefaultKnownFacts()): ReferralInfo {
  if (input.utmSource) {
    const hit = facts.utmFact(input.utmSource);
    if (hit) return { type: hit.type, source: hit.source, via: 'utm_source' };
  }

  const host = refererHost(input.referer);
  if (!host) {
    const pkg = input.appPackage ? appPackageFrom(input.appPackage) : undefined;
    const fact = pkg ? facts.referrerForHost(pkg) : undefined;
    if (fact) return { type: fact.type, source: fact.source, via: 'app_package', host: pkg };
    return { type: 'direct', via: 'none' };
  }

  if (input.siteHost) {
    const site = input.siteHost.trim().toLowerCase().replace(/^www\./, '');
    const h = host.replace(/^www\./, '');
    if (h === site || h.endsWith(`.${site}`)) return { type: 'direct', via: 'none' };
  }

  const fact = facts.referrerForHost(host);
  if (fact) return { type: fact.type, source: fact.source, via: 'referrer', host };
  return { type: 'other', via: 'referrer', host };
}

function refererHost(referer: string | undefined): string | undefined {
  if (!referer) return undefined;
  try {
    const u = new URL(referer);
    if (u.protocol !== 'http:' && u.protocol !== 'https:' && u.protocol !== 'android-app:') return undefined;
    return u.hostname.toLowerCase() || undefined;
  } catch {
    return undefined;
  }
}
