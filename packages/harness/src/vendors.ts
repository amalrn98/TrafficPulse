import { ModeProfile, SensorProfile, VendorProfile } from './types';

/**
 * The vendor side of the coverage matrix: how each AI vendor reaches a site, per mode.
 *
 * This list describes how to PRODUCE traffic and what its true label is. It is kept
 * apart from the classifier's known facts (which describe how to RECOGNISE traffic) on
 * purpose: if the harness generated requests from the classifier's own facts, every
 * test would pass by construction. User-Agent tokens appear in both places, because
 * they are what the vendors send.
 *
 * Every profile says how sure we are (`basis`). Only `documented` profiles come from the
 * vendor. `assumed` profiles are our best description until a real-agent run
 * (provenance `real_agent`) confirms or corrects them. Update them to `observed` then.
 * A mode with no profile is listed in `gaps` with the reason.
 */

/** Sensor shapes used by the simulated driver. */
export const SENSOR: Record<'person' | 'local_agent' | 'cloud_agent' | 'automation' | 'person_default' | 'local_agent_default' | 'cloud_agent_default' | 'scripted_agent', SensorProfile> = {
  person: { webdriver: false, softwareRenderer: false, humanInteraction: true },
  // An agent driving the person's own browser: same machine, no human pointer movement.
  local_agent: { webdriver: false, softwareRenderer: false, humanInteraction: false },
  // A cloud browser with automation flags hidden, rendering without a GPU.
  cloud_agent: { webdriver: false, softwareRenderer: true, humanInteraction: false },
  automation: { webdriver: true, softwareRenderer: true, humanInteraction: false },
  // Behaviour signals off, as on a default install: a person and a local agent send the same fields.
  person_default: { webdriver: false, softwareRenderer: false, humanInteraction: false, behavior: false },
  local_agent_default: { webdriver: false, softwareRenderer: false, humanInteraction: false, behavior: false },
  cloud_agent_default: { webdriver: false, softwareRenderer: true, humanInteraction: false, behavior: false },
  // An agent that moves the pointer by script.
  scripted_agent: { webdriver: false, softwareRenderer: false, humanInteraction: false, scripted: true },
};

const CRAWLER_HEADERS = { accept: '*/*', 'accept-encoding': 'gzip, br' };

const cloudAgent = (p: Omit<ModeProfile, 'ipSource' | 'agentHost' | 'platforms' | 'sensor'> & { asn: number }): ModeProfile => ({
  ...p,
  ipSource: 'datacenter',
  agentHost: 'cloud',
  platforms: ['linux'],
  sensor: SENSOR.cloud_agent,
});

const localAgent = (p: Omit<ModeProfile, 'ipSource' | 'agentHost' | 'sensor'>): ModeProfile => ({
  ...p,
  ipSource: 'residential',
  agentHost: 'local',
  sensor: SENSOR.local_agent,
});

export const VENDORS: readonly VendorProfile[] = [
  {
    id: 'openai',
    name: 'OpenAI',
    family: 'OpenAI',
    modes: {
      training_crawl: {
        basis: 'documented',
        sourceUrl: 'https://platform.openai.com/docs/bots',
        userAgent: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)',
        headers: CRAWLER_HEADERS,
        ipSource: 'vendor_published',
        rangeList: 'GPTBot',
      },
      search_index: {
        basis: 'documented',
        sourceUrl: 'https://platform.openai.com/docs/bots',
        note: 'The address comes from the OAI-SearchBot list OpenAI publishes at https://openai.com/searchbot.json.',
        userAgent: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot',
        headers: CRAWLER_HEADERS,
        ipSource: 'vendor_published',
        rangeList: 'OAI-SearchBot',
      },
      user_fetch: {
        basis: 'documented',
        sourceUrl: 'https://platform.openai.com/docs/bots',
        note: 'The address comes from the ChatGPT-User list OpenAI publishes at https://openai.com/chatgpt-user.json.',
        userAgent: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot',
        headers: CRAWLER_HEADERS,
        ipSource: 'vendor_published',
        rangeList: 'ChatGPT-User',
      },
      browser_agent: cloudAgent({
        basis: 'assumed',
        note: 'ChatGPT agent drives a Chrome browser in the cloud and signs its requests (Web Bot Auth). Platform and headers need a real-agent run.',
        asn: 8075,
        signs: true,
      }),
      app_link_click: {
        basis: 'assumed',
        note: 'ChatGPT adds utm_source=chatgpt.com to cited links.',
        referrer: 'https://chatgpt.com/',
        utmSource: 'chatgpt.com',
        androidPackage: 'com.openai.chatgpt',
        appName: 'ChatGPT',
        referralSource: 'chatgpt',
        linkOpen: { android: ['custom_tab', 'android_webview'], ios: ['ios_safari_view', 'ios_webview'] },
      },
    },
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    family: 'Anthropic',
    modes: {
      training_crawl: {
        basis: 'documented',
        sourceUrl: 'https://claude.com/crawling/bots.json',
        userAgent: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)',
        headers: CRAWLER_HEADERS,
        ipSource: 'vendor_published',
      },
      search_index: {
        basis: 'documented',
        sourceUrl: 'https://claude.com/crawling/bots.json',
        note: 'The exact User-Agent string is assumed.',
        userAgent: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-SearchBot/1.0; +searchbot@anthropic.com)',
        headers: CRAWLER_HEADERS,
        ipSource: 'vendor_published',
      },
      user_fetch: {
        basis: 'documented',
        note: 'Claude-User is documented in the Claude Help Center crawler article. The exact User-Agent string is assumed.',
        userAgent: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +Claude-User@anthropic.com)',
        headers: CRAWLER_HEADERS,
        ipSource: 'datacenter',
        asn: 396982,
      },
      browser_agent: localAgent({
        basis: 'assumed',
        note: "Claude in Chrome runs in the person's own Chrome, so it shares their IP, cookies and fingerprint. The hardest case to tell from a person.",
        platforms: ['windows', 'macos', 'linux'],
      }),
      app_link_click: {
        basis: 'assumed',
        referrer: 'https://claude.ai/',
        androidPackage: 'com.anthropic.claude',
        appName: 'Claude',
        referralSource: 'claude',
        linkOpen: { android: ['custom_tab'], ios: ['ios_safari_view'] },
      },
    },
  },
  {
    id: 'google',
    name: 'Google',
    family: 'Google',
    modes: {
      browser_agent: cloudAgent({
        basis: 'assumed',
        note: 'Google-Agent style agent running Chrome on Google Cloud. Unsigned here: the harness cannot sign with Google\'s key.',
        asn: 396982,
      }),
      app_link_click: {
        basis: 'assumed',
        referrer: 'https://gemini.google.com/',
        androidPackage: 'com.google.android.apps.bard',
        appName: 'Gemini',
        referralSource: 'gemini',
        linkOpen: { android: ['custom_tab'], ios: ['ios_safari_view'] },
      },
    },
    gaps: {
      search_index: 'Googlebot (search_crawl control) builds the index used by AI Overviews and Gemini; there is no separate AI index crawler.',
      training_crawl: 'Google-Extended is a robots.txt token, not a separate crawler. Training content is fetched by Googlebot, so it cannot be told apart from search crawling by request.',
      user_fetch: 'No documented user-triggered fetcher for Gemini answers yet.',
    },
  },
  {
    id: 'microsoft',
    name: 'Microsoft',
    family: 'Microsoft',
    modes: {
      browser_agent: localAgent({
        basis: 'assumed',
        note: 'Copilot actions in Edge run in the person\'s own browser.',
        platforms: ['windows', 'macos'],
        desktopBrowser: 'edge',
      }),
      app_link_click: {
        basis: 'assumed',
        referrer: 'https://copilot.microsoft.com/',
        utmSource: 'copilot.com',
        androidPackage: 'com.microsoft.copilot',
        appName: 'Copilot',
        referralSource: 'copilot',
        linkOpen: { android: ['custom_tab'], ios: ['ios_safari_view'] },
      },
    },
    gaps: {
      search_index: 'Bingbot (search_crawl control) builds the index used by Copilot.',
      training_crawl: 'No separate training crawler; Bingbot (search_crawl control) serves the index.',
      user_fetch: 'No documented user-triggered fetcher for Copilot answers.',
    },
  },
  {
    id: 'perplexity',
    name: 'Perplexity',
    family: 'Perplexity',
    modes: {
      search_index: {
        basis: 'documented',
        sourceUrl: 'https://docs.perplexity.ai/guides/bots',
        userAgent: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)',
        headers: CRAWLER_HEADERS,
        ipSource: 'vendor_published',
        rangeList: 'PerplexityBot',
      },
      user_fetch: {
        basis: 'documented',
        sourceUrl: 'https://docs.perplexity.ai/guides/bots',
        note: 'The address comes from the Perplexity-User list Perplexity publishes at https://www.perplexity.ai/perplexity-user.json.',
        userAgent: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)',
        headers: CRAWLER_HEADERS,
        ipSource: 'vendor_published',
        rangeList: 'Perplexity-User',
      },
      browser_agent: localAgent({
        basis: 'assumed',
        note: 'Comet is a Chromium browser on the person\'s device with a built-in agent.',
        platforms: ['windows', 'macos', 'android', 'ios'],
      }),
      app_link_click: {
        basis: 'assumed',
        referrer: 'https://www.perplexity.ai/',
        androidPackage: 'ai.perplexity.app.android',
        appName: 'Perplexity',
        referralSource: 'perplexity',
        linkOpen: { android: ['custom_tab', 'android_webview'], ios: ['ios_safari_view'] },
      },
    },
    gaps: {
      training_crawl: 'Perplexity says it does not train on crawled content. PerplexityBot builds the answer index (search_index).',
    },
  },
  {
    id: 'meta',
    name: 'Meta',
    family: 'Meta',
    modes: {
      training_crawl: {
        basis: 'documented',
        sourceUrl: 'https://developers.facebook.com/docs/sharing/webmasters/web-crawlers',
        userAgent: 'meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)',
        headers: CRAWLER_HEADERS,
        ipSource: 'datacenter',
        asn: 32934,
      },
      search_index: {
        basis: 'assumed',
        sourceUrl: 'https://developers.facebook.com/docs/sharing/webmasters/web-crawlers',
        userAgent: 'meta-webindexer/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)',
        headers: CRAWLER_HEADERS,
        ipSource: 'datacenter',
        asn: 32934,
      },
      user_fetch: {
        basis: 'documented',
        sourceUrl: 'https://developers.facebook.com/docs/sharing/webmasters/web-crawlers',
        userAgent: 'meta-externalfetcher/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)',
        headers: CRAWLER_HEADERS,
        ipSource: 'datacenter',
        asn: 32934,
      },
      app_link_click: {
        basis: 'assumed',
        note: 'Links opened from Meta AI inside Facebook or Instagram use the in-app browser (FBAN/FBAV tokens).',
        referrer: 'https://www.meta.ai/',
        appName: 'Meta AI',
        referralSource: 'meta_ai',
      },
    },
    gaps: { browser_agent: 'No public browser agent.' },
  },
  {
    id: 'amazon',
    name: 'Amazon',
    family: 'Amazon',
    modes: {
      training_crawl: {
        basis: 'documented',
        sourceUrl: 'https://developer.amazon.com/amazonbot',
        userAgent: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Amazonbot/0.1; +https://developer.amazon.com/support/amazonbot) Chrome/119.0.6045.214 Safari/537.36',
        headers: CRAWLER_HEADERS,
        ipSource: 'datacenter',
        asn: 16509,
        rdnsHost: 'crawler-1-2-3-4.crawl.amazonbot.amazon',
      },
      browser_agent: cloudAgent({
        basis: 'assumed',
        note: 'Nova Act agents run a Playwright-driven Chromium wherever the developer runs them, usually a cloud host.',
        asn: 16509,
      }),
    },
    gaps: {
      search_index: 'Amazonbot serves both training and Alexa answers (see training_crawl).',
      user_fetch: 'No documented user-triggered fetcher.',
      app_link_click: 'No known referrer from Alexa or Rufus answers.',
    },
  },
  {
    id: 'mistral',
    name: 'Mistral',
    family: 'Mistral',
    modes: {
      user_fetch: {
        basis: 'documented',
        note: 'MistralAI-User is documented by Mistral. The exact User-Agent string is assumed.',
        userAgent: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; MistralAI-User/1.0; +https://docs.mistral.ai/robots)',
        headers: CRAWLER_HEADERS,
        ipSource: 'datacenter',
        asn: 16276,
      },
      app_link_click: {
        basis: 'assumed',
        referrer: 'https://chat.mistral.ai/',
        appName: 'Le Chat',
        referralSource: 'mistral',
        linkOpen: { android: ['custom_tab'], ios: ['ios_safari_view'] },
      },
    },
    gaps: {
      search_index: 'No declared index crawler.',
      training_crawl: 'No declared training crawler.',
      browser_agent: 'No public browser agent.',
    },
  },
  {
    id: 'bytedance',
    name: 'ByteDance',
    family: 'ByteDance',
    modes: {
      training_crawl: {
        basis: 'documented',
        note: 'ByteDance publishes no IP ranges for Bytespider.',
        userAgent: 'Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; Bytespider; spider-feedback@bytedance.com)',
        headers: CRAWLER_HEADERS,
        ipSource: 'datacenter',
        asn: 396986,
      },
      app_link_click: {
        basis: 'assumed',
        referrer: 'https://www.doubao.com/',
        appName: 'Doubao',
        referralSource: 'doubao',
      },
    },
    gaps: {
      search_index: 'No declared index crawler.',
      user_fetch: 'No declared user-triggered fetcher.',
      browser_agent: 'No public browser agent.',
    },
  },
  {
    id: 'commoncrawl',
    name: 'Common Crawl',
    family: 'CommonCrawl',
    modes: {
      training_crawl: {
        basis: 'documented',
        sourceUrl: 'https://commoncrawl.org/ccbot',
        userAgent: 'CCBot/2.0 (https://commoncrawl.org/faq/)',
        headers: CRAWLER_HEADERS,
        ipSource: 'datacenter',
        asn: 16509,
      },
    },
    gaps: {
      search_index: 'Not an assistant.',
      user_fetch: 'Not an assistant.',
      browser_agent: 'Not an assistant.',
      app_link_click: 'Not an assistant.',
    },
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    family: 'DeepSeek',
    modes: {
      app_link_click: {
        basis: 'assumed',
        referrer: 'https://chat.deepseek.com/',
        appName: 'DeepSeek',
        referralSource: 'deepseek',
      },
    },
    gaps: {
      search_index: 'No declared index crawler.',
      training_crawl: 'No declared crawler and no published ranges.',
      user_fetch: 'No declared user-triggered fetcher.',
      browser_agent: 'No public browser agent.',
    },
  },
  {
    id: 'alibaba',
    name: 'Alibaba (Qwen)',
    family: 'Alibaba',
    modes: {
      app_link_click: {
        basis: 'assumed',
        referrer: 'https://chat.qwen.ai/',
        appName: 'Qwen',
        referralSource: 'qwen',
      },
    },
    gaps: {
      search_index: 'No declared index crawler.',
      training_crawl: 'No declared crawler and no published ranges.',
      user_fetch: 'No declared user-triggered fetcher.',
      browser_agent: 'No public browser agent.',
    },
  },
  {
    id: 'moonshot',
    name: 'Moonshot (Kimi)',
    family: 'Moonshot',
    modes: {
      app_link_click: {
        basis: 'assumed',
        referrer: 'https://www.kimi.com/',
        appName: 'Kimi',
        referralSource: 'kimi',
      },
    },
    gaps: {
      search_index: 'No declared index crawler.',
      training_crawl: 'No declared crawler and no published ranges.',
      user_fetch: 'No declared user-triggered fetcher.',
      browser_agent: 'No public browser agent.',
    },
  },
];

/** Control traffic: what the AI modes must be told apart from. */
export const CONTROLS = {
  searchCrawlers: [
    {
      id: 'googlebot',
      vendor: 'google',
      family: 'Google',
      basis: 'documented' as const,
      sourceUrl: 'https://developers.google.com/search/docs/crawling-indexing/overview-google-crawlers',
      userAgent: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    },
    {
      id: 'bingbot',
      vendor: 'microsoft',
      family: 'Microsoft',
      basis: 'documented' as const,
      sourceUrl: 'https://www.bing.com/webmasters/help/which-crawlers-does-bing-use-8c184ec0',
      userAgent: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm) Chrome/131.0.0.0 Safari/537.36',
    },
  ],
  scripts: <Array<{ id: string; userAgent: string; headers: Record<string, string> }>>[
    { id: 'python_requests', userAgent: 'python-requests/2.32.3', headers: { accept: '*/*', 'accept-encoding': 'gzip, deflate' } },
    { id: 'curl', userAgent: 'curl/8.7.1', headers: { accept: '*/*' } },
    // A scraper that copies a Chrome User-Agent but none of Chrome's other headers.
    { id: 'spoofed_chrome', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', headers: { accept: '*/*', 'accept-encoding': 'gzip' } },
  ],
  /** Organic human referrers besides direct visits. */
  humanReferrers: [
    { id: 'search', referrer: 'https://www.google.com/', type: 'search' as const, source: 'google' },
    { id: 'social', referrer: 'https://www.linkedin.com/', type: 'social' as const, source: 'linkedin' },
  ],
  /** Referrers an agent can arrive from: it searches, follows a social post or follows an AI answer. */
  agentReferrers: [
    { id: 'search', referrer: 'https://www.google.com/', type: 'search' as const, source: 'google' },
    { id: 'social', referrer: 'https://www.linkedin.com/', type: 'social' as const, source: 'linkedin' },
    { id: 'ai', referrer: 'https://chatgpt.com/', type: 'ai_answer' as const, source: 'chatgpt' },
  ],
};
