# AI Vendor Coverage

Generated from `packages/classifier/src/facts/vendors.ts` by `node scripts/vendor-coverage.mjs`. Do not edit by hand.

Each vendor is listed with all five modes (see the README section "How AI traffic reaches a site"). A mode is either an agent or app the classifier knows, or a gap with the reason. Verification: `ip_ranges` (published ranges), `rdns` (forward-confirmed reverse DNS), `web_bot_auth` (signed requests). Basis: `documented` by the vendor, `observed` in real traffic, or `assumed` until confirmed.

## Summary

| Vendor | Country | Publishes IP ranges | Training crawl | Search index | Fetch for a user | Browser agent | Link click from the app |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| OpenAI | US | yes | GPTBot | OAI-SearchBot | ChatGPT-User | ChatGPT agent | ChatGPT |
| Anthropic | US | yes | ClaudeBot | Claude-SearchBot | Claude-User | Claude in Chrome | Claude |
| Google | US | yes | Google-Extended | - | Google-CloudVertexBot | Google-Agent | Gemini |
| Microsoft | US | yes | - | - | - | Copilot in Edge | Copilot |
| Perplexity | US | yes | - | PerplexityBot | Perplexity-User | Comet | Perplexity |
| Meta | US | no | Meta-ExternalAgent | Meta-WebIndexer | Meta-ExternalFetcher | - | Meta AI |
| Apple | US | yes | Applebot-Extended | - | - | - | - |
| Amazon | US | no | Amazonbot | - | - | Nova Act | - |
| Mistral AI | FR | no | - | - | MistralAI-User | - | Le Chat |
| xAI | US | no | - | - | - | - | Grok |
| DeepSeek | CN | no | - | - | - | - | DeepSeek |
| ByteDance | CN | no | Bytespider | - | - | - | Doubao |
| Alibaba | CN | no | - | - | - | - | Qwen |
| Moonshot AI | CN | no | - | - | - | - | Kimi |
| Baidu | CN | no | - | - | - | - | ERNIE Bot |
| Zhipu AI | CN | no | - | - | - | - | ChatGLM |
| Cohere | CA | no | cohere-training-data-crawler | - | - | - | - |
| Common Crawl | US | no | CCBot | - | - | - | - |
| DuckDuckGo | US | no | - | - | DuckAssistBot | - | Duck.ai |

## OpenAI

| Mode | Agent or app | Identified by | Verification | Basis | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Training crawl | GPTBot | User-Agent `GPTBot` | ip_ranges | documented | Source: https://platform.openai.com/docs/bots |
| Search index | OAI-SearchBot | User-Agent `OAI-SearchBot` | ip_ranges | documented | Range list bundled (DEC-028). Source: https://platform.openai.com/docs/bots |
| Fetch for a user | ChatGPT-User | User-Agent `ChatGPT-User` | ip_ranges | documented | Range list bundled (DEC-028). Source: https://platform.openai.com/docs/bots |
| Browser agent | ChatGPT agent | browser User-Agent, Signature-Agent `https://chatgpt.com` | web_bot_auth | documented | Runs on a cloud host. Sends a normal Chrome User-Agent and signs requests (HTTP Message Signatures, Signature-Agent "https://chatgpt.com"). Source: https://help.openai.com/en/articles/11845367-chatgpt-works-cloud-browser-allowlisting |
| Link click from the app | ChatGPT | referrer `chatgpt.com`, referrer `chat.openai.com`, utm_source `chatgpt.com`, utm_source `chatgpt`, utm_source `openai`, package `com.openai.chatgpt` | - | documented | Links in ChatGPT answers carry utm_source=chatgpt.com. |

## Anthropic

| Mode | Agent or app | Identified by | Verification | Basis | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Training crawl | ClaudeBot | User-Agent `ClaudeBot` | ip_ranges | documented |  |
| Search index | Claude-SearchBot | User-Agent `Claude-SearchBot` | ip_ranges | documented |  |
| Fetch for a user | Claude-User | User-Agent `Claude-User` | ip_ranges | documented |  |
| Browser agent | Claude in Chrome | browser User-Agent | none | documented | Runs on the person's device. Drives the person's own Chrome: same User-Agent, IP and cookies as the person. |
| Link click from the app | Claude | referrer `claude.ai`, utm_source `claude`, utm_source `claude.ai`, package `com.anthropic.claude` | - | assumed |  |

## Google

| Mode | Agent or app | Identified by | Verification | Basis | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Training crawl | Google-Extended | User-Agent `Google-Extended`, robots.txt `Google-Extended` | none | documented | A robots.txt control token, not a crawler. Googlebot fetches the content, so training use cannot be separated from search crawling by request. Source: https://developers.google.com/search/docs/crawling-indexing/google-common-crawlers |
| Search index | - | - | - | - | Googlebot (a search crawler) builds the index used by AI Overviews, AI Mode and Gemini. There is no separate AI index crawler. |
| Fetch for a user | Google-CloudVertexBot | User-Agent `Google-CloudVertexBot` | rdns | documented | Crawls on request of the site owner for Vertex AI Agents, not for Gemini answers. Source: https://developers.google.com/search/docs/crawling-indexing/google-common-crawlers |
| Browser agent | Google-Agent | User-Agent `Google-Agent`, Signature-Agent `https://agent.bot.goog` | web_bot_auth | documented | Runs on a cloud host. Used by AI agents hosted on Google infrastructure. Google signs only a subset of its requests (Signature-Agent g="https://agent.bot.goog"), so unsigned requests must still be checked by IP and reverse DNS. The User-Agent contains `compatible; Google-Agent;` (mobile and desktop strings are documented) and is a rule. Google lists its ranges in user-triggered-agents.json, which is not bundled yet (the host is not reachable from the build sandbox), so an unsigned request is `unverified`, except from an address inside a bundled Google range (Googlebot), because range verification is family wide (DEC-028). Source: https://developers.google.com/crawling/docs/crawlers-fetchers/web-bot-auth |
| Link click from the app | Gemini | referrer `gemini.google.com`, referrer `bard.google.com`, utm_source `gemini`, package `com.google.android.apps.bard` | - | assumed | The Android app sends an android-app:// referrer. |

## Microsoft

| Mode | Agent or app | Identified by | Verification | Basis | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Training crawl | - | - | - | - | No separate training crawler. |
| Search index | - | - | - | - | Bingbot (a search crawler) builds the index used by Copilot. |
| Fetch for a user | - | - | - | - | No documented user-triggered fetcher. Copilot answers come from the Bing index. |
| Browser agent | Copilot in Edge | browser User-Agent | none | assumed | Runs on the person's device. Acts in the person's Edge browser. |
| Link click from the app | Copilot | referrer `copilot.microsoft.com`, referrer `copilot.cloud.microsoft`, utm_source `copilot.com`, utm_source `copilot`, package `com.microsoft.copilot` | - | assumed |  |

## Perplexity

| Mode | Agent or app | Identified by | Verification | Basis | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Training crawl | - | - | - | - | Perplexity says it does not train on crawled content. |
| Search index | PerplexityBot | User-Agent `PerplexityBot` | ip_ranges | documented | Source: https://docs.perplexity.ai/guides/bots |
| Fetch for a user | Perplexity-User | User-Agent `Perplexity-User` | ip_ranges | documented | Range list bundled (DEC-028). Source: https://docs.perplexity.ai/guides/bots |
| Browser agent | Comet | browser User-Agent | none | documented | Runs on the person's device. A Chromium browser the person installs; the agent acts in it. |
| Link click from the app | Perplexity | referrer `perplexity.ai`, utm_source `perplexity`, utm_source `perplexity.ai`, package `ai.perplexity.app.android` | - | assumed |  |

## Meta

| Mode | Agent or app | Identified by | Verification | Basis | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Training crawl | Meta-ExternalAgent | User-Agent `Meta-ExternalAgent` | none | documented | Source: https://developers.facebook.com/docs/sharing/webmasters/web-crawlers |
| Search index | Meta-WebIndexer | User-Agent `Meta-WebIndexer` | none | assumed | Indexes pages for Meta AI answers. Source: https://developers.facebook.com/docs/sharing/webmasters/web-crawlers |
| Fetch for a user | Meta-ExternalFetcher | User-Agent `Meta-ExternalFetcher` | none | documented | Source: https://developers.facebook.com/docs/sharing/webmasters/web-crawlers |
| Browser agent | - | - | - | - | No public browser agent. |
| Link click from the app | Meta AI | referrer `meta.ai` | - | assumed | Meta AI inside WhatsApp, Instagram and Facebook opens links in those apps. |

## Apple

| Mode | Agent or app | Identified by | Verification | Basis | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Training crawl | Applebot-Extended | User-Agent `Applebot-Extended`, robots.txt `Applebot-Extended` | none | documented | A robots.txt control token. Applebot fetches the content. Source: https://support.apple.com/en-us/119829 |
| Search index | - | - | - | - | Applebot (a search crawler) builds the index for Siri and Spotlight. |
| Fetch for a user | - | - | - | - | No documented user-triggered fetcher. |
| Browser agent | - | - | - | - | No public browser agent. |
| Link click from the app | - | - | - | - | Apple Intelligence answers send no known referrer. |

## Amazon

| Mode | Agent or app | Identified by | Verification | Basis | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Training crawl | Amazonbot | User-Agent `Amazonbot` | rdns | documented | Also used for Alexa answers; Amazon does not separate the two. Source: https://developer.amazon.com/amazonbot |
| Search index | - | - | - | - | Amazonbot serves both uses (see training_crawl). |
| Fetch for a user | - | - | - | - | No documented user-triggered fetcher. |
| Browser agent | Nova Act | browser User-Agent | none | assumed | Runs on a cloud host. A developer SDK that drives Chromium with a normal browser User-Agent, usually on a cloud host. |
| Link click from the app | - | - | - | - | No known referrer from Alexa+ or Rufus answers. |

## Mistral AI

| Mode | Agent or app | Identified by | Verification | Basis | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Training crawl | - | - | - | - | No declared training crawler. |
| Search index | - | - | - | - | No declared index crawler. |
| Fetch for a user | MistralAI-User | User-Agent `MistralAI-User` | none | documented | Source: https://docs.mistral.ai/robots |
| Browser agent | - | - | - | - | No public browser agent. |
| Link click from the app | Le Chat | referrer `chat.mistral.ai`, package `ai.mistral.chat` | - | assumed |  |

## xAI

| Mode | Agent or app | Identified by | Verification | Basis | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Training crawl | - | - | - | - | No declared crawler and no published ranges. |
| Search index | - | - | - | - | No declared index crawler. |
| Fetch for a user | - | - | - | - | No declared user-triggered fetcher. |
| Browser agent | - | - | - | - | No public browser agent. |
| Link click from the app | Grok | referrer `grok.com`, package `ai.x.grok` | - | assumed | Grok inside X opens links in the X app (social referral). |

## DeepSeek

| Mode | Agent or app | Identified by | Verification | Basis | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Training crawl | - | - | - | - | No declared crawler and no published ranges. |
| Search index | - | - | - | - | No declared index crawler. |
| Fetch for a user | - | - | - | - | No declared user-triggered fetcher. |
| Browser agent | - | - | - | - | No public browser agent. |
| Link click from the app | DeepSeek | referrer `chat.deepseek.com`, package `com.deepseek.chat` | - | assumed |  |

## ByteDance

| Mode | Agent or app | Identified by | Verification | Basis | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Training crawl | Bytespider | User-Agent `Bytespider` | none | assumed | Widely reported in server logs; ByteDance publishes no documentation or ranges. |
| Search index | - | - | - | - | No declared index crawler. |
| Fetch for a user | - | - | - | - | No declared user-triggered fetcher. |
| Browser agent | - | - | - | - | No public browser agent. |
| Link click from the app | Doubao | referrer `doubao.com` | - | assumed |  |

## Alibaba

| Mode | Agent or app | Identified by | Verification | Basis | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Training crawl | - | - | - | - | No declared crawler and no published ranges. |
| Search index | - | - | - | - | No declared index crawler. |
| Fetch for a user | - | - | - | - | No declared user-triggered fetcher. |
| Browser agent | - | - | - | - | No public browser agent. |
| Link click from the app | Qwen | referrer `chat.qwen.ai`, referrer `tongyi.aliyun.com` | - | assumed |  |

## Moonshot AI

| Mode | Agent or app | Identified by | Verification | Basis | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Training crawl | - | - | - | - | No declared crawler and no published ranges. |
| Search index | - | - | - | - | No declared index crawler. |
| Fetch for a user | - | - | - | - | No declared user-triggered fetcher. |
| Browser agent | - | - | - | - | No public browser agent. |
| Link click from the app | Kimi | referrer `kimi.com`, referrer `kimi.moonshot.cn` | - | assumed |  |

## Baidu

| Mode | Agent or app | Identified by | Verification | Basis | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Training crawl | - | - | - | - | No declared training crawler. Baiduspider (a search crawler) is verified by reverse DNS. |
| Search index | - | - | - | - | Baiduspider (a search crawler) builds the index. |
| Fetch for a user | - | - | - | - | No declared user-triggered fetcher. |
| Browser agent | - | - | - | - | No public browser agent. |
| Link click from the app | ERNIE Bot | referrer `yiyan.baidu.com` | - | assumed |  |

## Zhipu AI

| Mode | Agent or app | Identified by | Verification | Basis | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Training crawl | - | - | - | - | No declared crawler and no published ranges. |
| Search index | - | - | - | - | No declared index crawler. |
| Fetch for a user | - | - | - | - | No declared user-triggered fetcher. |
| Browser agent | - | - | - | - | No public browser agent. |
| Link click from the app | ChatGLM | referrer `chatglm.cn` | - | assumed |  |

## Cohere

| Mode | Agent or app | Identified by | Verification | Basis | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Training crawl | cohere-training-data-crawler | User-Agent `Cohere-AI` | none | assumed |  |
| Search index | - | - | - | - | No declared index crawler. |
| Fetch for a user | - | - | - | - | No declared user-triggered fetcher. |
| Browser agent | - | - | - | - | No public browser agent. |
| Link click from the app | - | - | - | - | No consumer app with a known referrer. |

## Common Crawl

| Mode | Agent or app | Identified by | Verification | Basis | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Training crawl | CCBot | User-Agent `CCBot` | none | documented | An open crawl that many labs train on. Source: https://commoncrawl.org/ccbot |
| Search index | - | - | - | - | Not an assistant product. |
| Fetch for a user | - | - | - | - | Not an assistant product. |
| Browser agent | - | - | - | - | Not an assistant product. |
| Link click from the app | - | - | - | - | Not an assistant product. |

## DuckDuckGo

| Mode | Agent or app | Identified by | Verification | Basis | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Training crawl | - | - | - | - | DuckDuckGo does not train models. |
| Search index | - | - | - | - | DuckDuckBot (a search crawler) builds the index. |
| Fetch for a user | DuckAssistBot | User-Agent `DuckAssistBot` | none | documented | Source: https://duckduckgo.com/duckduckgo-help-pages/results/duckassistbot |
| Browser agent | - | - | - | - | No public browser agent. |
| Link click from the app | Duck.ai | referrer `duck.ai` | - | assumed |  |

