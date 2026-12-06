import { HostingAsnFact, InAppFact, RdnsFact, ReferrerFact, SignatureAgentFact, UtmFact } from './types';
import { AI_VENDORS, OTHER_AI_REFERRERS, OTHER_AI_UTM_SOURCES } from './vendors';

/** AI referrer hosts and android-app:// packages, derived from the vendor registry. */
function aiReferrers(): ReferrerFact[] {
  const out: ReferrerFact[] = [];
  for (const v of AI_VENDORS) {
    if (!v.app) continue;
    for (const domain of [...v.app.referrers, ...v.app.androidPackages]) out.push({ domain, source: v.app.source, type: 'ai_answer' });
  }
  for (const r of OTHER_AI_REFERRERS) out.push({ domain: r.domain, source: r.source, type: 'ai_answer' });
  return out;
}

function aiUtmSources(): UtmFact[] {
  const out: UtmFact[] = [];
  for (const v of AI_VENDORS) for (const value of v.app?.utmSources || []) out.push({ value, source: v.app!.source, type: 'ai_answer' });
  for (const u of OTHER_AI_UTM_SOURCES) out.push({ value: u.value, source: u.source, type: 'ai_answer' });
  return out;
}

function aiInApps(): InAppFact[] {
  const out: InAppFact[] = [];
  for (const v of AI_VENDORS) for (const value of v.app?.androidPackages || []) out.push({ match: 'package', value, app: v.app!.app });
  return out;
}

/**
 * Bundled known facts. These are defaults: the server can add to them at runtime
 * (see KnownFacts.merge) without a release.
 */

/**
 * Referrer domains. More specific hosts are listed before their parent domains. The AI
 * entries come from the vendor registry (vendors.ts).
 */
export const DEFAULT_REFERRERS: ReferrerFact[] = [
  ...aiReferrers(),

  // Search engines
  { domain: 'google.com', source: 'google', type: 'search' },
  { domain: 'bing.com', source: 'bing', type: 'search' },
  { domain: 'duckduckgo.com', source: 'duckduckgo', type: 'search' },
  { domain: 'search.yahoo.com', source: 'yahoo', type: 'search' },
  { domain: 'yandex.ru', source: 'yandex', type: 'search' },
  { domain: 'yandex.com', source: 'yandex', type: 'search' },
  { domain: 'baidu.com', source: 'baidu', type: 'search' },
  { domain: 'ecosia.org', source: 'ecosia', type: 'search' },
  { domain: 'search.brave.com', source: 'brave', type: 'search' },
  { domain: 'kagi.com', source: 'kagi', type: 'search' },
  { domain: 'com.google.android.googlequicksearchbox', source: 'google', type: 'search' },

  // Social
  { domain: 't.co', source: 'x', type: 'social' },
  { domain: 'x.com', source: 'x', type: 'social' },
  { domain: 'twitter.com', source: 'x', type: 'social' },
  { domain: 'facebook.com', source: 'facebook', type: 'social' },
  { domain: 'linkedin.com', source: 'linkedin', type: 'social' },
  { domain: 'lnkd.in', source: 'linkedin', type: 'social' },
  { domain: 'reddit.com', source: 'reddit', type: 'social' },
  { domain: 'news.ycombinator.com', source: 'hacker_news', type: 'social' },
];

/** utm_source values AI products add to outbound links, from the vendor registry. */
export const DEFAULT_UTM_SOURCES: UtmFact[] = aiUtmSources();

/**
 * Reverse-DNS suffixes published by crawler operators for forward-confirmed
 * reverse DNS verification.
 */
export const DEFAULT_RDNS: RdnsFact[] = [
  {
    actorFamily: 'Google',
    identifiers: ['Googlebot', 'Google-Extended', 'GoogleOther'],
    suffixes: ['.googlebot.com', '.google.com', '.googleusercontent.com'],
    sourceUrl: 'https://developers.google.com/search/docs/crawling-indexing/verifying-googlebot',
  },
  {
    actorFamily: 'Microsoft',
    identifiers: ['Bingbot'],
    suffixes: ['.search.msn.com'],
    sourceUrl: 'https://www.bing.com/webmasters/help/how-to-verify-bingbot-3905dc26',
  },
  {
    actorFamily: 'Apple',
    identifiers: ['Applebot', 'Applebot-Extended'],
    suffixes: ['.applebot.apple.com'],
    sourceUrl: 'https://support.apple.com/en-us/119829',
  },
  {
    actorFamily: 'Amazon',
    identifiers: ['Amazonbot'],
    suffixes: ['.crawl.amazonbot.amazon'],
    sourceUrl: 'https://developer.amazon.com/amazonbot',
  },
  {
    actorFamily: 'GenericCrawler',
    identifiers: ['DuckDuckBot'],
    suffixes: ['.duckduckgo.com'],
    sourceUrl: 'https://duckduckgo.com/duckduckgo-help-pages/results/duckduckbot',
  },
  {
    actorFamily: 'GenericCrawler',
    identifiers: ['YandexBot'],
    suffixes: ['.yandex.ru', '.yandex.net', '.yandex.com'],
    sourceUrl: 'https://yandex.com/support/webmaster/robot-workings/check-yandex-robots.html',
  },
  {
    actorFamily: 'GenericCrawler',
    identifiers: ['Baiduspider'],
    suffixes: ['.baidu.com', '.baidu.jp'],
    sourceUrl: 'https://help.baidu.com/question?prod_id=99&class=0&id=3001',
  },
];

/**
 * Autonomous systems that mainly host servers. Traffic from them is very unlikely to
 * be a person on a home or mobile connection (VPNs aside, which are listed separately).
 * The list is a starting point; the server can add more at runtime.
 */
export const DEFAULT_HOSTING_ASNS: HostingAsnFact[] = [
  { asn: 16509, org: 'Amazon AWS', kind: 'cloud' },
  { asn: 14618, org: 'Amazon AWS', kind: 'cloud' },
  { asn: 15169, org: 'Google', kind: 'cloud' },
  { asn: 396982, org: 'Google Cloud', kind: 'cloud' },
  { asn: 8075, org: 'Microsoft Azure', kind: 'cloud' },
  { asn: 31898, org: 'Oracle Cloud', kind: 'cloud' },
  { asn: 45102, org: 'Alibaba Cloud', kind: 'cloud' },
  { asn: 136907, org: 'Huawei Cloud', kind: 'cloud' },
  { asn: 55990, org: 'Huawei Cloud', kind: 'cloud' },
  { asn: 132203, org: 'Tencent Cloud', kind: 'cloud' },
  { asn: 36351, org: 'IBM Cloud (SoftLayer)', kind: 'cloud' },
  { asn: 14061, org: 'DigitalOcean', kind: 'hosting' },
  { asn: 24940, org: 'Hetzner', kind: 'hosting' },
  { asn: 213230, org: 'Hetzner Cloud', kind: 'hosting' },
  { asn: 16276, org: 'OVHcloud', kind: 'hosting' },
  { asn: 63949, org: 'Akamai Linode', kind: 'hosting' },
  { asn: 20473, org: 'Vultr (Choopa)', kind: 'hosting' },
  { asn: 51167, org: 'Contabo', kind: 'hosting' },
  { asn: 12876, org: 'Scaleway', kind: 'hosting' },
  { asn: 197540, org: 'netcup', kind: 'hosting' },
  { asn: 60781, org: 'LeaseWeb', kind: 'hosting' },
  { asn: 28753, org: 'LeaseWeb', kind: 'hosting' },
  { asn: 46606, org: 'Unified Layer', kind: 'hosting' },
  { asn: 26496, org: 'GoDaddy', kind: 'hosting' },
  { asn: 13335, org: 'Cloudflare', kind: 'cloud' },
  { asn: 54113, org: 'Fastly', kind: 'cloud' },
  { asn: 9009, org: 'M247', kind: 'vpn_proxy' },
  { asn: 212238, org: 'Datacamp (CDN77)', kind: 'vpn_proxy' },
  { asn: 60068, org: 'Datacamp (CDN77)', kind: 'vpn_proxy' },
  { asn: 136787, org: 'TEFINCOM (NordVPN)', kind: 'vpn_proxy' },
];

/**
 * Apps whose in-app browsers can be recognized. Android WebViews may send the app's
 * package in X-Requested-With (newer WebView versions can turn this off). Social apps
 * add their own User-Agent tokens on both Android and iOS. Other iOS in-app browsers
 * have no reliable marker, so only the referrer and utm_source identify them.
 */
export const DEFAULT_IN_APPS: InAppFact[] = [
  ...aiInApps(),
  // Google app and search
  { match: 'package', value: 'com.google.android.googlequicksearchbox', app: 'Google' },
  { match: 'ua_token', value: 'GSA/', app: 'Google' },
  // Social and messaging
  { match: 'package', value: 'com.facebook.katana', app: 'Facebook' },
  { match: 'ua_token', value: 'FBAN/', app: 'Facebook' },
  { match: 'ua_token', value: 'FBAV/', app: 'Facebook' },
  { match: 'ua_token', value: 'FB_IAB/', app: 'Facebook' },
  { match: 'package', value: 'com.instagram.android', app: 'Instagram' },
  { match: 'ua_token', value: 'Instagram ', app: 'Instagram' },
  { match: 'package', value: 'com.linkedin.android', app: 'LinkedIn' },
  { match: 'ua_token', value: 'LinkedInApp', app: 'LinkedIn' },
  { match: 'package', value: 'com.zhiliaoapp.musically', app: 'TikTok' },
  { match: 'ua_token', value: 'musical_ly', app: 'TikTok' },
  { match: 'ua_token', value: 'BytedanceWebview', app: 'TikTok' },
  { match: 'package', value: 'com.twitter.android', app: 'X' },
  { match: 'package', value: 'com.reddit.frontpage', app: 'Reddit' },
  { match: 'ua_token', value: 'Snapchat', app: 'Snapchat' },
  { match: 'ua_token', value: 'Pinterest', app: 'Pinterest' },
  { match: 'ua_token', value: 'MicroMessenger/', app: 'WeChat' },
  { match: 'ua_token', value: ' Line/', app: 'LINE' },
  { match: 'package', value: 'com.slack', app: 'Slack' },
  { match: 'package', value: 'com.google.android.gm', app: 'Gmail' },
];

/** Agents that sign requests with Web Bot Auth, derived from the vendor registry. */
export const DEFAULT_SIGNATURE_AGENTS: SignatureAgentFact[] = AI_VENDORS.flatMap((v) =>
  v.agents
    .filter((a) => a.signatureAgent)
    .map((a) => ({
      origin: a.signatureAgent!,
      actorType: 'ai_agent' as const,
      actorName: a.name,
      actorFamily: v.actorFamily,
      intent: 'rag_inference' as const,
      vendorId: v.id,
      mode: a.mode,
      source: 'vendor_registry',
    }))
);
