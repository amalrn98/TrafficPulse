import { ActorFamily } from '../types';

/**
 * AI vendor coverage as data: for every major AI vendor, how it reaches a site in each
 * of the five modes, and what identifies each mode. A mode the vendor has no agent for
 * (or none that can be recognized) is listed in `gaps` with the reason, so coverage is
 * explicit rather than implied by what is missing.
 *
 * The registry is the single source for the AI parts of the bundled known facts:
 * referrer domains, utm_source values and in-app packages are derived from it (see
 * defaults.ts). User-Agent rules stay in signatures.ts; a test checks that every agent
 * listed here has a matching rule with the right family and category.
 *
 * `basis` says how sure the entry is:
 * - documented: the vendor publishes it (sourceUrl)
 * - observed: seen in real traffic (harness `real_agent` runs or published logs)
 * - assumed: our best description until it is confirmed or corrected
 */

/**
 * How a vendor reaches a site.
 * - training_crawl: bulk crawl for model training
 * - search_index: crawl ahead of time to build an AI answer or search index (DEC-013)
 * - user_fetch: fetch of a page because a user asked a question
 * - browser_agent: an agent driving a real browser
 * - app_link_click: a person clicking a link in the vendor's AI app or site
 */
export type VendorMode = 'training_crawl' | 'search_index' | 'user_fetch' | 'browser_agent' | 'app_link_click';
export const VENDOR_MODES: readonly VendorMode[] = ['training_crawl', 'search_index', 'user_fetch', 'browser_agent', 'app_link_click'];

export type FactBasis = 'documented' | 'observed' | 'assumed';

/** How an agent's claimed identity can be confirmed. */
export type IdentityCheck = 'ip_ranges' | 'rdns' | 'web_bot_auth';

export interface VendorAgentFact {
  mode: Exclude<VendorMode, 'app_link_click'>;
  /** Product or bot name, e.g. "GPTBot" or "ChatGPT agent". */
  name: string;
  /** Identifier of the User-Agent rule in signatures.ts. Absent when the agent sends a normal browser User-Agent. */
  identifier?: string;
  /** robots.txt token, when it differs from the User-Agent or has no User-Agent of its own. */
  robotsToken?: string;
  /** Ways to confirm the identity. Empty: the claim cannot be verified. */
  verification: IdentityCheck[];
  /** Published IP range list, when there is one. */
  ipRangesUrl?: string;
  /** Browser agents: where the browser runs. */
  host?: 'cloud' | 'local';
  /** Web Bot Auth Signature-Agent origin, for agents that sign their requests. */
  signatureAgent?: string;
  basis: FactBasis;
  sourceUrl?: string;
  note?: string;
}

export interface VendorAppFact {
  /** App name shown on the dashboard, e.g. "ChatGPT". */
  app: string;
  /** referralSource value, e.g. "chatgpt". */
  source: string;
  /** Referrer hosts, and Android package names that appear as android-app://<package>/ referrers. */
  referrers: string[];
  /** utm_source values the app adds to outbound links (lowercase). */
  utmSources: string[];
  /** Android package names (X-Requested-With and android-app:// referrers). */
  androidPackages: string[];
  basis: FactBasis;
  note?: string;
}

export interface AiVendorFact {
  /** Stable id, e.g. "openai". */
  id: string;
  name: string;
  actorFamily: ActorFamily;
  /** ISO 3166-1 alpha-2 country of the vendor's headquarters. */
  country: string;
  /** Whether the vendor publishes IP ranges for any of its agents. */
  publishesIpRanges: boolean;
  agents: VendorAgentFact[];
  app?: VendorAppFact;
  /** Modes with no agent or app entry, and why. */
  gaps: Partial<Record<VendorMode, string>>;
}

const NOT_ASSISTANT = 'Not an assistant product.';

export const AI_VENDORS: readonly AiVendorFact[] = [
  {
    id: 'openai',
    name: 'OpenAI',
    actorFamily: 'OpenAI',
    country: 'US',
    publishesIpRanges: true,
    agents: [
      { mode: 'training_crawl', name: 'GPTBot', identifier: 'GPTBot', verification: ['ip_ranges'], ipRangesUrl: 'https://openai.com/gptbot.json', basis: 'documented', sourceUrl: 'https://platform.openai.com/docs/bots' },
      { mode: 'search_index', name: 'OAI-SearchBot', identifier: 'OAI-SearchBot', verification: ['ip_ranges'], ipRangesUrl: 'https://openai.com/searchbot.json', basis: 'documented', sourceUrl: 'https://platform.openai.com/docs/bots', note: 'Range list bundled (DEC-028).' },
      { mode: 'user_fetch', name: 'ChatGPT-User', identifier: 'ChatGPT-User', verification: ['ip_ranges'], ipRangesUrl: 'https://openai.com/chatgpt-user.json', basis: 'documented', sourceUrl: 'https://platform.openai.com/docs/bots', note: 'Range list bundled (DEC-028).' },
      { mode: 'browser_agent', name: 'ChatGPT agent', verification: ['web_bot_auth'], host: 'cloud', signatureAgent: 'https://chatgpt.com', basis: 'documented', sourceUrl: 'https://help.openai.com/en/articles/11845367-chatgpt-works-cloud-browser-allowlisting', note: 'Sends a normal Chrome User-Agent and signs requests (HTTP Message Signatures, Signature-Agent "https://chatgpt.com").' },
    ],
    app: { app: 'ChatGPT', source: 'chatgpt', referrers: ['chatgpt.com', 'chat.openai.com'], utmSources: ['chatgpt.com', 'chatgpt', 'openai'], androidPackages: ['com.openai.chatgpt'], basis: 'documented', note: 'Links in ChatGPT answers carry utm_source=chatgpt.com.' },
    gaps: {},
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    actorFamily: 'Anthropic',
    country: 'US',
    publishesIpRanges: true,
    agents: [
      { mode: 'training_crawl', name: 'ClaudeBot', identifier: 'ClaudeBot', verification: ['ip_ranges'], ipRangesUrl: 'https://claude.com/crawling/bots.json', basis: 'documented' },
      { mode: 'search_index', name: 'Claude-SearchBot', identifier: 'Claude-SearchBot', verification: ['ip_ranges'], ipRangesUrl: 'https://claude.com/crawling/bots.json', basis: 'documented' },
      { mode: 'user_fetch', name: 'Claude-User', identifier: 'Claude-User', verification: ['ip_ranges'], ipRangesUrl: 'https://claude.com/crawling/bots.json', basis: 'documented' },
      { mode: 'browser_agent', name: 'Claude in Chrome', verification: [], host: 'local', basis: 'documented', note: 'Drives the person\'s own Chrome: same User-Agent, IP and cookies as the person.' },
    ],
    app: { app: 'Claude', source: 'claude', referrers: ['claude.ai'], utmSources: ['claude', 'claude.ai'], androidPackages: ['com.anthropic.claude'], basis: 'assumed' },
    gaps: {},
  },
  {
    id: 'google',
    name: 'Google',
    actorFamily: 'Google',
    country: 'US',
    publishesIpRanges: true,
    agents: [
      { mode: 'training_crawl', name: 'Google-Extended', identifier: 'Google-Extended', robotsToken: 'Google-Extended', verification: [], basis: 'documented', sourceUrl: 'https://developers.google.com/search/docs/crawling-indexing/google-common-crawlers', note: 'A robots.txt control token, not a crawler. Googlebot fetches the content, so training use cannot be separated from search crawling by request.' },
      { mode: 'user_fetch', name: 'Google-CloudVertexBot', identifier: 'Google-CloudVertexBot', verification: ['rdns'], basis: 'documented', sourceUrl: 'https://developers.google.com/search/docs/crawling-indexing/google-common-crawlers', note: 'Crawls on request of the site owner for Vertex AI Agents, not for Gemini answers.' },
      { mode: 'browser_agent', name: 'Google-Agent', identifier: 'Google-Agent', verification: ['web_bot_auth'], host: 'cloud', signatureAgent: 'https://agent.bot.goog', basis: 'documented', sourceUrl: 'https://developers.google.com/crawling/docs/crawlers-fetchers/web-bot-auth', note: 'Used by AI agents hosted on Google infrastructure. Google signs only a subset of its requests (Signature-Agent g="https://agent.bot.goog"), so unsigned requests must still be checked by IP and reverse DNS. The User-Agent contains `compatible; Google-Agent;` (mobile and desktop strings are documented) and is a rule. Google lists its ranges in user-triggered-agents.json, which is not bundled yet (the host is not reachable from the build sandbox), so an unsigned request is `unverified`, except from an address inside a bundled Google range (Googlebot), because range verification is family wide (DEC-028).' },
    ],
    app: { app: 'Gemini', source: 'gemini', referrers: ['gemini.google.com', 'bard.google.com'], utmSources: ['gemini'], androidPackages: ['com.google.android.apps.bard'], basis: 'assumed', note: 'The Android app sends an android-app:// referrer.' },
    gaps: {
      search_index: 'Googlebot (a search crawler) builds the index used by AI Overviews, AI Mode and Gemini. There is no separate AI index crawler.',
    },
  },
  {
    id: 'microsoft',
    name: 'Microsoft',
    actorFamily: 'Microsoft',
    country: 'US',
    publishesIpRanges: true,
    agents: [
      { mode: 'browser_agent', name: 'Copilot in Edge', verification: [], host: 'local', basis: 'assumed', note: 'Acts in the person\'s Edge browser.' },
    ],
    app: { app: 'Copilot', source: 'copilot', referrers: ['copilot.microsoft.com', 'copilot.cloud.microsoft'], utmSources: ['copilot.com', 'copilot'], androidPackages: ['com.microsoft.copilot'], basis: 'assumed' },
    gaps: {
      training_crawl: 'No separate training crawler.',
      search_index: 'Bingbot (a search crawler) builds the index used by Copilot.',
      user_fetch: 'No documented user-triggered fetcher. Copilot answers come from the Bing index.',
    },
  },
  {
    id: 'perplexity',
    name: 'Perplexity',
    actorFamily: 'Perplexity',
    country: 'US',
    publishesIpRanges: true,
    agents: [
      { mode: 'search_index', name: 'PerplexityBot', identifier: 'PerplexityBot', verification: ['ip_ranges'], ipRangesUrl: 'https://www.perplexity.ai/perplexitybot.json', basis: 'documented', sourceUrl: 'https://docs.perplexity.ai/guides/bots' },
      { mode: 'user_fetch', name: 'Perplexity-User', identifier: 'Perplexity-User', verification: ['ip_ranges'], ipRangesUrl: 'https://www.perplexity.ai/perplexity-user.json', basis: 'documented', sourceUrl: 'https://docs.perplexity.ai/guides/bots', note: 'Range list bundled (DEC-028).' },
      { mode: 'browser_agent', name: 'Comet', verification: [], host: 'local', basis: 'documented', note: 'A Chromium browser the person installs; the agent acts in it.' },
    ],
    app: { app: 'Perplexity', source: 'perplexity', referrers: ['perplexity.ai'], utmSources: ['perplexity', 'perplexity.ai'], androidPackages: ['ai.perplexity.app.android'], basis: 'assumed' },
    gaps: { training_crawl: 'Perplexity says it does not train on crawled content.' },
  },
  {
    id: 'meta',
    name: 'Meta',
    actorFamily: 'Meta',
    country: 'US',
    publishesIpRanges: false,
    agents: [
      { mode: 'training_crawl', name: 'Meta-ExternalAgent', identifier: 'Meta-ExternalAgent', verification: [], basis: 'documented', sourceUrl: 'https://developers.facebook.com/docs/sharing/webmasters/web-crawlers' },
      { mode: 'search_index', name: 'Meta-WebIndexer', identifier: 'Meta-WebIndexer', verification: [], basis: 'assumed', sourceUrl: 'https://developers.facebook.com/docs/sharing/webmasters/web-crawlers', note: 'Indexes pages for Meta AI answers.' },
      { mode: 'user_fetch', name: 'Meta-ExternalFetcher', identifier: 'Meta-ExternalFetcher', verification: [], basis: 'documented', sourceUrl: 'https://developers.facebook.com/docs/sharing/webmasters/web-crawlers' },
    ],
    app: { app: 'Meta AI', source: 'meta_ai', referrers: ['meta.ai'], utmSources: [], androidPackages: [], basis: 'assumed', note: 'Meta AI inside WhatsApp, Instagram and Facebook opens links in those apps.' },
    gaps: { browser_agent: 'No public browser agent.' },
  },
  {
    id: 'apple',
    name: 'Apple',
    actorFamily: 'Apple',
    country: 'US',
    publishesIpRanges: true,
    agents: [
      { mode: 'training_crawl', name: 'Applebot-Extended', identifier: 'Applebot-Extended', robotsToken: 'Applebot-Extended', verification: [], basis: 'documented', sourceUrl: 'https://support.apple.com/en-us/119829', note: 'A robots.txt control token. Applebot fetches the content.' },
    ],
    gaps: {
      search_index: 'Applebot (a search crawler) builds the index for Siri and Spotlight.',
      user_fetch: 'No documented user-triggered fetcher.',
      browser_agent: 'No public browser agent.',
      app_link_click: 'Apple Intelligence answers send no known referrer.',
    },
  },
  {
    id: 'amazon',
    name: 'Amazon',
    actorFamily: 'Amazon',
    country: 'US',
    publishesIpRanges: false,
    agents: [
      { mode: 'training_crawl', name: 'Amazonbot', identifier: 'Amazonbot', verification: ['rdns'], basis: 'documented', sourceUrl: 'https://developer.amazon.com/amazonbot', note: 'Also used for Alexa answers; Amazon does not separate the two.' },
      { mode: 'browser_agent', name: 'Nova Act', verification: [], host: 'cloud', basis: 'assumed', note: 'A developer SDK that drives Chromium with a normal browser User-Agent, usually on a cloud host.' },
    ],
    gaps: {
      search_index: 'Amazonbot serves both uses (see training_crawl).',
      user_fetch: 'No documented user-triggered fetcher.',
      app_link_click: 'No known referrer from Alexa+ or Rufus answers.',
    },
  },
  {
    id: 'mistral',
    name: 'Mistral AI',
    actorFamily: 'Mistral',
    country: 'FR',
    publishesIpRanges: false,
    agents: [
      { mode: 'user_fetch', name: 'MistralAI-User', identifier: 'MistralAI-User', verification: [], basis: 'documented', sourceUrl: 'https://docs.mistral.ai/robots' },
    ],
    app: { app: 'Le Chat', source: 'mistral', referrers: ['chat.mistral.ai'], utmSources: [], androidPackages: ['ai.mistral.chat'], basis: 'assumed' },
    gaps: {
      training_crawl: 'No declared training crawler.',
      search_index: 'No declared index crawler.',
      browser_agent: 'No public browser agent.',
    },
  },
  {
    id: 'xai',
    name: 'xAI',
    actorFamily: 'xAI',
    country: 'US',
    publishesIpRanges: false,
    agents: [],
    app: { app: 'Grok', source: 'grok', referrers: ['grok.com'], utmSources: [], androidPackages: ['ai.x.grok'], basis: 'assumed', note: 'Grok inside X opens links in the X app (social referral).' },
    gaps: {
      training_crawl: 'No declared crawler and no published ranges.',
      search_index: 'No declared index crawler.',
      user_fetch: 'No declared user-triggered fetcher.',
      browser_agent: 'No public browser agent.',
    },
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    actorFamily: 'DeepSeek',
    country: 'CN',
    publishesIpRanges: false,
    agents: [],
    app: { app: 'DeepSeek', source: 'deepseek', referrers: ['chat.deepseek.com'], utmSources: [], androidPackages: ['com.deepseek.chat'], basis: 'assumed' },
    gaps: {
      training_crawl: 'No declared crawler and no published ranges.',
      search_index: 'No declared index crawler.',
      user_fetch: 'No declared user-triggered fetcher.',
      browser_agent: 'No public browser agent.',
    },
  },
  {
    id: 'bytedance',
    name: 'ByteDance',
    actorFamily: 'ByteDance',
    country: 'CN',
    publishesIpRanges: false,
    agents: [
      { mode: 'training_crawl', name: 'Bytespider', identifier: 'Bytespider', verification: [], basis: 'assumed', note: 'Widely reported in server logs; ByteDance publishes no documentation or ranges.' },
    ],
    app: { app: 'Doubao', source: 'doubao', referrers: ['doubao.com'], utmSources: [], androidPackages: [], basis: 'assumed' },
    gaps: {
      search_index: 'No declared index crawler.',
      user_fetch: 'No declared user-triggered fetcher.',
      browser_agent: 'No public browser agent.',
    },
  },
  {
    id: 'alibaba',
    name: 'Alibaba',
    actorFamily: 'Alibaba',
    country: 'CN',
    publishesIpRanges: false,
    agents: [],
    app: { app: 'Qwen', source: 'qwen', referrers: ['chat.qwen.ai', 'tongyi.aliyun.com'], utmSources: [], androidPackages: [], basis: 'assumed' },
    gaps: {
      training_crawl: 'No declared crawler and no published ranges.',
      search_index: 'No declared index crawler.',
      user_fetch: 'No declared user-triggered fetcher.',
      browser_agent: 'No public browser agent.',
    },
  },
  {
    id: 'moonshot',
    name: 'Moonshot AI',
    actorFamily: 'Moonshot',
    country: 'CN',
    publishesIpRanges: false,
    agents: [],
    app: { app: 'Kimi', source: 'kimi', referrers: ['kimi.com', 'kimi.moonshot.cn'], utmSources: [], androidPackages: [], basis: 'assumed' },
    gaps: {
      training_crawl: 'No declared crawler and no published ranges.',
      search_index: 'No declared index crawler.',
      user_fetch: 'No declared user-triggered fetcher.',
      browser_agent: 'No public browser agent.',
    },
  },
  {
    id: 'baidu',
    name: 'Baidu',
    actorFamily: 'Baidu',
    country: 'CN',
    publishesIpRanges: false,
    agents: [],
    app: { app: 'ERNIE Bot', source: 'ernie', referrers: ['yiyan.baidu.com'], utmSources: [], androidPackages: [], basis: 'assumed' },
    gaps: {
      training_crawl: 'No declared training crawler. Baiduspider (a search crawler) is verified by reverse DNS.',
      search_index: 'Baiduspider (a search crawler) builds the index.',
      user_fetch: 'No declared user-triggered fetcher.',
      browser_agent: 'No public browser agent.',
    },
  },
  {
    id: 'zhipu',
    name: 'Zhipu AI',
    actorFamily: 'Zhipu',
    country: 'CN',
    publishesIpRanges: false,
    agents: [],
    app: { app: 'ChatGLM', source: 'chatglm', referrers: ['chatglm.cn'], utmSources: [], androidPackages: [], basis: 'assumed' },
    gaps: {
      training_crawl: 'No declared crawler and no published ranges.',
      search_index: 'No declared index crawler.',
      user_fetch: 'No declared user-triggered fetcher.',
      browser_agent: 'No public browser agent.',
    },
  },
  {
    id: 'cohere',
    name: 'Cohere',
    actorFamily: 'Cohere',
    country: 'CA',
    publishesIpRanges: false,
    agents: [
      { mode: 'training_crawl', name: 'cohere-training-data-crawler', identifier: 'Cohere-AI', verification: [], basis: 'assumed' },
    ],
    gaps: {
      search_index: 'No declared index crawler.',
      user_fetch: 'No declared user-triggered fetcher.',
      browser_agent: 'No public browser agent.',
      app_link_click: 'No consumer app with a known referrer.',
    },
  },
  {
    id: 'commoncrawl',
    name: 'Common Crawl',
    actorFamily: 'CommonCrawl',
    country: 'US',
    publishesIpRanges: false,
    agents: [
      { mode: 'training_crawl', name: 'CCBot', identifier: 'CCBot', verification: [], basis: 'documented', sourceUrl: 'https://commoncrawl.org/ccbot', note: 'An open crawl that many labs train on.' },
    ],
    gaps: { search_index: NOT_ASSISTANT, user_fetch: NOT_ASSISTANT, browser_agent: NOT_ASSISTANT, app_link_click: NOT_ASSISTANT },
  },
  {
    id: 'duckduckgo',
    name: 'DuckDuckGo',
    actorFamily: 'GenericCrawler',
    country: 'US',
    publishesIpRanges: false,
    agents: [
      { mode: 'user_fetch', name: 'DuckAssistBot', identifier: 'DuckAssistBot', verification: [], basis: 'documented', sourceUrl: 'https://duckduckgo.com/duckduckgo-help-pages/results/duckassistbot' },
    ],
    app: { app: 'Duck.ai', source: 'duck_ai', referrers: ['duck.ai'], utmSources: [], androidPackages: [], basis: 'assumed' },
    gaps: {
      training_crawl: 'DuckDuckGo does not train models.',
      search_index: 'DuckDuckBot (a search crawler) builds the index.',
      browser_agent: 'No public browser agent.',
    },
  },
];

/** AI answer engines that are not tracked as vendors with modes, but whose referrers count. */
export const OTHER_AI_REFERRERS: ReadonlyArray<{ domain: string; source: string }> = [
  { domain: 'you.com', source: 'you' },
  { domain: 'phind.com', source: 'phind' },
  { domain: 'poe.com', source: 'poe' },
];
export const OTHER_AI_UTM_SOURCES: ReadonlyArray<{ value: string; source: string }> = [
  { value: 'you.com', source: 'you' },
  { value: 'phind', source: 'phind' },
];

const agentByIdentifier = new Map<string, { vendor: AiVendorFact; agent: VendorAgentFact }>();
for (const vendor of AI_VENDORS) {
  for (const agent of vendor.agents) {
    if (agent.identifier) agentByIdentifier.set(agent.identifier, { vendor, agent });
  }
}

/** The vendor and mode of a declared agent, from its User-Agent rule identifier. */
export function vendorAgentForIdentifier(identifier: string | undefined): { vendor: AiVendorFact; agent: VendorAgentFact } | undefined {
  return identifier ? agentByIdentifier.get(identifier) : undefined;
}

const MODE_LABEL: Record<VendorMode, string> = {
  training_crawl: 'Training crawl',
  search_index: 'Search index',
  user_fetch: 'Fetch for a user',
  browser_agent: 'Browser agent',
  app_link_click: 'Link click from the app',
};

/** Escapes text for a Markdown table cell: backslashes first, then pipes. */
function cell(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
}

/**
 * Markdown table of the registry, written to docs/VENDORS.md by
 * scripts/vendor-coverage.mjs. A test checks that the file is current.
 */
export function renderVendorCoverage(): string {
  const out: string[] = [
    '# AI Vendor Coverage',
    '',
    'Generated from `packages/classifier/src/facts/vendors.ts` by `node scripts/vendor-coverage.mjs`. Do not edit by hand.',
    '',
    'Each vendor is listed with all five modes (see the README section "How AI traffic reaches a site"). A mode is either an agent or app the classifier knows, or a gap with the reason. Verification: `ip_ranges` (published ranges), `rdns` (forward-confirmed reverse DNS), `web_bot_auth` (signed requests). Basis: `documented` by the vendor, `observed` in real traffic, or `assumed` until confirmed.',
    '',
    '## Summary',
    '',
    '| Vendor | Country | Publishes IP ranges | ' + VENDOR_MODES.map((m) => MODE_LABEL[m]).join(' | ') + ' |',
    '| :--- | :--- | :--- | ' + VENDOR_MODES.map(() => ':---').join(' | ') + ' |',
  ];
  for (const v of AI_VENDORS) {
    const cols = VENDOR_MODES.map((mode) => {
      if (mode === 'app_link_click') return v.app ? cell(v.app.app) : '-';
      const names = v.agents.filter((a) => a.mode === mode).map((a) => a.name);
      return names.length ? cell(names.join(', ')) : '-';
    });
    out.push(`| ${cell(v.name)} | ${v.country} | ${v.publishesIpRanges ? 'yes' : 'no'} | ${cols.join(' | ')} |`);
  }
  out.push('');
  for (const v of AI_VENDORS) {
    out.push(`## ${v.name}`, '');
    out.push('| Mode | Agent or app | Identified by | Verification | Basis | Notes |', '| :--- | :--- | :--- | :--- | :--- | :--- |');
    for (const mode of VENDOR_MODES) {
      if (mode === 'app_link_click') {
        if (v.app) {
          const ids = [
            ...v.app.referrers.map((r) => `referrer \`${r}\``),
            ...v.app.utmSources.map((u) => `utm_source \`${u}\``),
            ...v.app.androidPackages.map((p) => `package \`${p}\``),
          ];
          out.push(`| ${MODE_LABEL[mode]} | ${cell(v.app.app)} | ${ids.join(', ')} | - | ${v.app.basis} | ${cell(v.app.note || '')} |`);
        } else {
          out.push(`| ${MODE_LABEL[mode]} | - | - | - | - | ${cell(v.gaps[mode] || '')} |`);
        }
        continue;
      }
      const agents = v.agents.filter((a) => a.mode === mode);
      if (!agents.length) {
        out.push(`| ${MODE_LABEL[mode]} | - | - | - | - | ${cell(v.gaps[mode] || '')} |`);
        continue;
      }
      for (const a of agents) {
        const ids = [a.identifier ? `User-Agent \`${a.identifier}\`` : 'browser User-Agent', a.robotsToken ? `robots.txt \`${a.robotsToken}\`` : '', a.signatureAgent ? `Signature-Agent \`${a.signatureAgent}\`` : ''].filter(Boolean);
        const notes = [a.host ? `Runs ${a.host === 'local' ? "on the person's device" : 'on a cloud host'}.` : '', a.note || '', a.sourceUrl ? `Source: ${a.sourceUrl}` : '']
          .filter(Boolean)
          .join(' ');
        out.push(`| ${MODE_LABEL[mode]} | ${cell(a.name)} | ${ids.join(', ')} | ${a.verification.join(', ') || 'none'} | ${a.basis} | ${cell(notes)} |`);
      }
    }
    out.push('');
  }
  return out.join('\n');
}
