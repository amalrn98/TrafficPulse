import { HostingAsnFact, RdnsFact, ReferrerFact, UtmFact } from './types';

/**
 * Bundled known facts. These are defaults: the server can add to them at runtime
 * (see KnownFacts.merge) without a release.
 */

/** Referrer domains. More specific hosts are listed before their parent domains. */
export const DEFAULT_REFERRERS: ReferrerFact[] = [
  // AI answer engines and assistants
  { domain: 'chatgpt.com', source: 'chatgpt', type: 'ai_answer' },
  { domain: 'chat.openai.com', source: 'chatgpt', type: 'ai_answer' },
  { domain: 'perplexity.ai', source: 'perplexity', type: 'ai_answer' },
  { domain: 'gemini.google.com', source: 'gemini', type: 'ai_answer' },
  { domain: 'bard.google.com', source: 'gemini', type: 'ai_answer' },
  { domain: 'copilot.microsoft.com', source: 'copilot', type: 'ai_answer' },
  { domain: 'copilot.cloud.microsoft', source: 'copilot', type: 'ai_answer' },
  { domain: 'claude.ai', source: 'claude', type: 'ai_answer' },
  { domain: 'chat.mistral.ai', source: 'mistral', type: 'ai_answer' },
  { domain: 'chat.deepseek.com', source: 'deepseek', type: 'ai_answer' },
  { domain: 'grok.com', source: 'grok', type: 'ai_answer' },
  { domain: 'meta.ai', source: 'meta_ai', type: 'ai_answer' },
  { domain: 'you.com', source: 'you', type: 'ai_answer' },
  { domain: 'phind.com', source: 'phind', type: 'ai_answer' },
  { domain: 'poe.com', source: 'poe', type: 'ai_answer' },
  { domain: 'kimi.com', source: 'kimi', type: 'ai_answer' },
  { domain: 'chat.qwen.ai', source: 'qwen', type: 'ai_answer' },
  // Mobile apps send android-app://<package>/ referrers
  { domain: 'com.openai.chatgpt', source: 'chatgpt', type: 'ai_answer' },
  { domain: 'ai.perplexity.app.android', source: 'perplexity', type: 'ai_answer' },
  { domain: 'com.anthropic.claude', source: 'claude', type: 'ai_answer' },
  { domain: 'com.microsoft.copilot', source: 'copilot', type: 'ai_answer' },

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

/** utm_source values AI products add to outbound links. */
export const DEFAULT_UTM_SOURCES: UtmFact[] = [
  { value: 'chatgpt.com', source: 'chatgpt', type: 'ai_answer' },
  { value: 'chatgpt', source: 'chatgpt', type: 'ai_answer' },
  { value: 'openai', source: 'chatgpt', type: 'ai_answer' },
  { value: 'perplexity', source: 'perplexity', type: 'ai_answer' },
  { value: 'perplexity.ai', source: 'perplexity', type: 'ai_answer' },
  { value: 'copilot.com', source: 'copilot', type: 'ai_answer' },
  { value: 'copilot', source: 'copilot', type: 'ai_answer' },
  { value: 'gemini', source: 'gemini', type: 'ai_answer' },
  { value: 'claude', source: 'claude', type: 'ai_answer' },
  { value: 'claude.ai', source: 'claude', type: 'ai_answer' },
  { value: 'you.com', source: 'you', type: 'ai_answer' },
  { value: 'phind', source: 'phind', type: 'ai_answer' },
];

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
  { asn: 136787, org: 'TEFINCOM (NordVPN)', kind: 'vpn_proxy' },
];
