# TrafficPulse

<p align="center">
  <strong>Plug-in traffic intelligence for the agentic web: see how much of your site's traffic comes from AI crawlers, AI agents, people sent by AI answers, and ordinary human visitors.</strong>
</p>

<p align="center">
  <a href="https://github.com/amalrn98/TrafficPulse/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="License: Apache 2.0"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D20.0.0-green.svg" alt="Node Version"></a>
  <a href="https://github.com/amalrn98/TrafficPulse/actions/workflows/ci.yml"><img src="https://github.com/amalrn98/TrafficPulse/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI Status"></a>
</p>

> **Project status: early stage.** This README states plainly what works today and where TrafficPulse is going. The ingestion pipeline, middleware, browser sensor and dashboard work. The classifier is layered: known facts and verified identities first, then weighted evidence scoring, then session judgment, with Web Bot Auth, a review queue and an agent test harness. The decision model is a pilot report only and no model runs in the product. CDN connectors are built and tested on fixtures only; the streaming pipeline is not started. See [Current State](#current-state) and [Roadmap](#roadmap).

---

## Why TrafficPulse

A growing share of web traffic is not a person in a browser. It is a mix of:

- **AI crawlers** collecting content (GPTBot, ClaudeBot, CCBot, and many others).
- **AI agents** acting for a user in real time, often in a real Chrome browser that looks human.
- **Search crawlers** (Googlebot, Bingbot).
- **Scripts and scrapers** (Python clients, headless browsers, CLI tools).
- **Humans**, some of whom now arrive by clicking a link in an AI answer instead of a search result.

Standard analytics tools count most of this as "visitors". Bot-management products (Cloudflare, Akamai, DataDome, HUMAN) detect much of it, but they are mostly built for security teams who want to block traffic.

TrafficPulse is built for **marketing, content and data teams** who want to *measure* it. The questions it answers:

1. How much of our content is read by AI systems, and by which ones?
2. How many visits are AI agents acting for a user, compared with real people?
3. How many humans reach us through AI answers (ChatGPT, Perplexity, Gemini, Copilot) compared with search and direct traffic?
4. How much traffic can't be classified with confidence?

The goal is plug and play: an enterprise adds TrafficPulse to its site or CDN and reads the answers from a live dashboard.

---

## Design Principles

These principles apply to the current code and to every future version.

- **Real data only.** Production mode never generates synthetic analytics. Demo data is flagged (`isDemo: true`) and stored separately.
- **The server decides.** Classification happens on the server. Any classification a client claims about itself is ignored.
- **Evidence, not guesses.** Every classification records the signals that produced it, so a person can see *why* a visit was labeled the way it was.
- **"Unknown" is a valid answer.** Traffic with weak or conflicting evidence is labeled `unknown`, and the dashboard shows that share openly instead of forcing it into a category.
- **Honest confidence.** Confidence scores are heuristic until they are measured against labeled real-world traffic. They are only presented as calibrated probabilities once calibration has been measured on TrafficPulse traffic.
- **We can't see what happens after a fetch.** Detecting that an AI company's crawler fetched a page shows retrieval. It does not show whether the content was used for training, stored, or discarded.
- **Privacy by default.** No keystrokes, form values or raw inputs are ever collected. Behavioral signals are opt-in. Stored IPs are partially masked.

---

## Target Architecture

TrafficPulse is built in six layers, numbered 0 to 5.

| Layer | Name | What it does |
| :--- | :--- | :--- |
| **0** | Collection | Browser script, app middleware and CDN connectors send events to the ingestion API |
| **1** | Fast path (known facts) | Known bots, vendor IP ranges, reverse DNS, signed requests and previously approved identifiers. Confident matches are decided here |
| **2** | Evidence scoring | Combines per-request signals: handshake fingerprint, datacenter or home IP, header consistency, browser-script results, AI referrer |
| **3** | Session judgment | Looks at many requests from one visitor over time and can revise the label |
| **4** | Decision model (System One) | A fast decision model turns the evidence into one typed label with a calibrated probability |
| **5** | Storage and dashboard | Analytics store, live dashboard, review queue and exports |

Layers 1 to 4 make up the real-time classifier. Cases the decision model is unsure about go to a review queue, and the answers a person gives there feed back into layers 1 and 4. That is how the system learns.

### The real-time classifier

Detection should not rely on one signal. A single header is easy to fake, but a combination of signals is much harder to fake. The real-time classifier has four layers.

```mermaid
flowchart TD
    Req[Incoming request] --> Fast

    subgraph L1["Layer 1: Fast path (known facts)"]
        Fast["Known bot signatures<br/>Vendor-published IP ranges<br/>Reverse-DNS verification<br/>Signed agent requests (Web Bot Auth)<br/>Previously approved identifiers"]
    end

    Fast -->|Confident match| Result
    Fast -->|No confident match| Score

    subgraph L2["Layer 2: Evidence scoring (per request)"]
        Score["TLS / HTTP2 fingerprint<br/>Datacenter vs residential IP, ASN<br/>Header consistency<br/>Browser sensor results<br/>AI referrer / UTM source"]
    end

    Score --> Session

    subgraph L3["Layer 3: Session judgment (over time)"]
        Session["Crawl path and request timing<br/>Asset loading, robots.txt access<br/>Interaction across page views<br/>Label revised as evidence grows"]
    end

    Session --> Model

    subgraph L4["Layer 4: Decision model (System One)"]
        Model["Typed label + calibrated probability<br/>Reference: Google Gemini Decisions API (opt-in),<br/>gradient-boosted trees<br/>Swap in any model you choose"]
    end

    Model --> Result

    Result["Classification<br/>actor type, verification status, confidence, evidence list"]
```

1. **Fast path.** Known facts that are cheap to check and close to certain: known crawler names, published vendor IP ranges, forward-confirmed reverse DNS (the method Google and Bing recommend), cryptographically signed agent requests, and identifiers a person has already labeled in the review queue. This settles most declared crawler traffic almost instantly.
2. **Evidence scoring.** Every other signal adds or removes evidence instead of ending the decision early. A Chrome User-Agent with a Python TLS fingerprint and a cloud-provider IP adds up to strong evidence of automation, even though each signal is weak on its own.
3. **Session judgment.** Some agents look human on the first request and only show their pattern over several. Session-level analysis looks at crawl path, timing, asset loading and interaction, and can revise a label later.
4. **Decision model (System One).** The evidence from layers 1 to 3 goes to a fast decision model with a fixed question: human, AI agent, AI crawler, search crawler, automation, or unknown? It returns one typed label and a probability. See [The decision model](#the-decision-model-system-one) below.

### The decision model (System One)

A "System One" decision model gives a fast, focused judgment instead of free-form text. It receives a structured summary of the evidence and returns a typed label with a probability. TrafficPulse keeps one reference setup and a plain interface, so you can use the model you prefer:

| Option | What it is | Strengths | Concerns |
| :--- | :--- | :--- | :--- |
| **Google Gemini Decisions API** (reference) | Google's hosted decision endpoint, built on the Gemini Decision 1 model for closed-set choices | Large provider, low input price with no output-token charge, no GPU to run | Hosted only, so visitor data leaves the customer's infrastructure (opt-in per customer). Measured zero-shot on harness traffic, it was no better than evidence scoring (see [docs/DECISION_MODELS.md](docs/DECISION_MODELS.md)) |
| **Gradient-boosted trees** (LightGBM / XGBoost, exported to ONNX) | A small tabular model trained only on our own data | Target under 1 ms, runs anywhere, fully self-hosted, easy to inspect | Needs enough labeled data first. Calibration must be added and measured separately |
| **Your own model** | Any model behind `POST /v1/systemone`, or a service with the same request and response shape | You choose the model, license and hosting | You measure it first, with the pilot runner in `packages/harness/pilot` |

How it is used:

- **Where it runs.** On the server after ingestion, once per session or new identifier, with the result cached. It is never added to the request path inside a customer's middleware.
- **Hard evidence wins.** An IP inside a vendor's published range stays verified whatever the model says. The model decides only what layers 1 to 3 leave open.
- **Chosen by measurement.** Any model is tested on the same labeled TrafficPulse traffic before it is used (the pilot runner does this). The one with the best accuracy and calibration becomes the default.
- **Unsure means unknown.** When the model's probability is below a set threshold, the visit is labeled `unknown` and the identifier goes to the review queue.
- **Swappable.** The decision model sits behind one interface, so a better model can replace it without changing the rest of the system. Where possible, TrafficPulse uses the shared System One protocol (`POST /v1/systemone`), which several providers support, so switching providers is mostly a configuration change.
- **Calibrated confidence.** If the chosen model's probabilities prove calibrated on our traffic, they replace the current heuristic confidence values, and the dashboard reports them as measured probabilities.
- **Privacy.** Self-hosted options are the default. Using a hosted API is an explicit opt-in for each customer.

Label sources for training and testing:
- Verified bots (certain bot examples).
- Logged-in users who complete purchases (near-certain humans).
- A test harness that runs known agents (browser-use, Playwright, agent-mode browsers) against test sites.
- Cases a person has labeled in the review queue.

### Model choice and distribution (decided)

1. **Baseline: gradient-boosted trees.** Trained on our labeled traffic and exported to ONNX. The model file is small (KB to a few MB), so it is stored in this repo.
2. **Reference hosted model: the Google Gemini Decisions API.** Opt-in per customer. It charges per use and sends data to a third party.
3. **Your own model.** Any model behind the shared protocol can replace either of the above. Nothing else in the system changes.
4. **Final pick by measurement.** Whichever performs best on our labeled traffic becomes the default.

How the weights are shipped:
- GitHub rejects files over 100 MB, so only the gradient-boosted model is stored in this repo.
- Decision-model weights over 100 MB (including any fine-tuned versions) go in a model repo on Hugging Face. This repo pins the exact version by commit hash in its config.
- `docker compose up` downloads the pinned weights on first start. A Docker image with the weights already included is also offered.
- Before a model is adopted, its license, size and latency are checked and recorded.

### Review queue and learning loop

The review queue replaces the need for a separate language model. It collects:
- New identifiers (a new User-Agent, IP network or TLS fingerprint) that have appeared often enough to matter.
- Sessions where the decision model's probability was below the threshold.

A person labels them using the evidence view. Approved labels are used in two ways:
1. They are added to the known-facts cache, so layer 1 recognizes that identifier immediately next time.
2. They become training and test data for the decision model in layer 4.

Safeguards:
- An identifier only enters the queue after it crosses a volume threshold, and each site's queue has a size cap. Random or rotating User-Agents cannot flood it.
- User-Agent text and any linked pages are written by the visitor and treated as untrusted. They are shown to the reviewer as data, never acted on automatically.

Current implementation (DEC-016): a non-browser User-Agent or a datacenter network that stays unknown or low-confidence enters the queue after `REVIEW_MIN_COUNT` requests (default 5). Sessions with at least 3 requests whose label is unknown or below 50% confidence enter at once. Browser User-Agents are never queued as identifiers. Approving a User-Agent or network adds a known fact; sessions are kept as labels only. Approved items are exported as labeled examples at `/api/v1/admin/review/export`.

### Integration tiers

The strongest signals are not visible everywhere. TLS handshakes, for example, end at the CDN or load balancer, so application code never sees them. TrafficPulse therefore supports several integration levels, and the dashboard shows which tier each site uses so readers know how much to trust the numbers.

| Tier | How you install it | Signals available | Expected strength |
| :--- | :--- | :--- | :--- |
| **1. Browser sensor** | One `<script>` tag | JS execution, automation flags, opt-in interaction signals, referrer | Good for humans, weak on agents and non-JS crawlers |
| **2. App middleware** | Next.js, Express or Cloudflare Workers package | Full headers, client IP, ASN, reverse DNS, non-JS crawlers | Medium |
| **3. CDN / edge connector** | A Cloudflare Worker, or a Fastly or Akamai rule, copies the handshake data into headers ([docs/EDGE.md](docs/EDGE.md)) | TLS (JA3/JA4) and HTTP/2 fingerprints, TLS version, ALPN | Strong |

Tiers can be combined. A site running tiers 1 and 2 gets both server-side and browser-side evidence for the same visit.

### How AI traffic reaches a site

Most AI traffic never runs JavaScript, so the browser sensor alone misses it. Each AI vendor reaches a site in up to five modes, and each mode is visible to different tiers:

| Mode | Examples | Runs JS? | Visible to |
| :--- | :--- | :--- | :--- |
| Training crawl | GPTBot, ClaudeBot, Google-Extended, Bytespider, Meta-ExternalAgent | No | Tiers 2 and 3 only |
| Search index crawl | OAI-SearchBot, Claude-SearchBot, PerplexityBot, Meta-WebIndexer | No | Tiers 2 and 3 only. Builds an AI answer index ahead of any question |
| Fetch for a user's question | ChatGPT-User, Claude-User, Perplexity-User, MistralAI-User | No | Tiers 2 and 3 only |
| Agent driving a real browser | ChatGPT agent, Perplexity Comet, browser-use and similar | Yes | All tiers. Often a datacenter IP; some sign requests (Web Bot Auth) |
| Person clicks a link in the AI app | In-app browser (WebView) or the device's default browser | Yes | All tiers. A human with an AI referral |

The same five modes repeat for every vendor (OpenAI, Anthropic, Google, Meta, Amazon, Microsoft, Perplexity, Mistral, ByteDance, DeepSeek, Alibaba, Moonshot and others) and, for the last two modes, on every client platform (Android, iOS, Windows, macOS, Linux). TrafficPulse does not write a rule for each combination. Each event is described on separate axes:

- **Who:** vendor or family.
- **What:** actor type and intent (training, answering a user, agent, human).
- **How sure:** verified by IP range, reverse DNS or signature; claimed; inferred.
- **Client environment:** OS, browser, and whether it is an in-app browser and which app.

New vendors are added as known facts (User-Agent tokens, IP ranges, reverse-DNS rules, referrer domains), not code. The bundled vendor registry lists every major vendor with all five modes, each as a known agent or a gap with the reason: see [docs/VENDORS.md](docs/VENDORS.md). Vendors that publish no IP ranges stay `claimed` and are judged on network evidence. How the signals interact across vendors and platforms is learned by the decision model from labeled traffic, produced by the test-harness matrix (Phase 2).

### Data pipeline

```mermaid
flowchart LR
    Sources["Browser sensor<br/>Middleware<br/>CDN connectors"] --> Ingest["Ingestion API<br/>auth, validation, rate limits"]
    Ingest --> Stream["Event stream<br/>(queue)"]
    Stream --> Classify["Real-time classifier<br/>layers 1-4"]
    Classify --> Store[("Analytics store<br/>(ClickHouse or similar)")]
    Classify -->|Unsure or new| Review["Review queue"]
    Review -->|Approved labels| Known[("Known facts cache")]
    Review -->|Approved labels| Labels[("Training data")]
    Known --> Classify
    Labels --> Classify
    Store --> Dash["Live dashboard"]
    Store --> Export["Exports<br/>warehouse, API"]
```

The event store is SQLite or PostgreSQL through Prisma. By default events are classified in the ingestion request; an optional Redis Streams queue moves that work to workers, and an optional ClickHouse copy holds events for analytics (DEC-036, DEC-037). Dashboard reads still use the main database.

### Dashboard: what customers see

- **Traffic mix over time:** AI crawlers, AI agents, search crawlers, automation, humans from AI answers, other humans, unknown.
- **Top actors:** which crawlers and agents visit, how often, and whether their identity was verified.
- **AI referral traffic:** humans arriving from ChatGPT, Perplexity, Gemini, Copilot and similar sources.
- **Content exposure:** which pages AI systems fetch most.
- **Evidence view:** for any classified visit, the signals that produced the label.
- **Review queue:** new identifiers and low-confidence sessions waiting for a person to label them.
- **Confidence and coverage:** the share of traffic labeled `unknown`, and which integration tiers are active.

---

## Current State

This table describes the code in this repository today.

| Area | Status | Notes |
| :--- | :--- | :--- |
| Ingestion API (`POST /api/v1/events`) | Working | Schema validation, 64 KB limit, idempotency keys, per-IP and per-site rate limits, API key and Origin checks |
| Middleware (Next.js, Express, Cloudflare Workers) | Working | Non-blocking, fail-open, bounded retries |
| Browser sensor (`trafficpulse.js`) | Working | ~3.1 KB gzipped (it was ~2.2 KB before these checks), honors DNT and GPC, opt-out API. Environment checks (booleans) on by default; pointer and WebGL signals opt-in. Real headless Chromium passes every environment check; a naive stealth patch fails the navigator check, and a patch with a `toString` cover-up passes it, and 21 of 35 driven agent browsers were then called human on residential addresses (driven browsers only, DEC-032) |
| Dashboard | Working | Timeseries, top actors, robots.txt preset generator. Live updates through a Server-Sent Events stream with polling as a fallback, and a per-site panel of the integration tiers its events arrived through (Tier 3 counted only when a TLS fingerprint came with the event) (DEC-038) |
| Storage | Working | SQLite or PostgreSQL via Prisma, retention pruning, tenant isolation by `siteId` |
| Operations | Working | Health and liveness probes, Prometheus metrics, Docker image |
| Known bot signatures | Working | 48 User-Agent patterns in `packages/classifier/src/signatures.ts`, plus tokens added at runtime through the known-facts API |
| Vendor IP range verification | Working | Bundled lists in `packages/classifier/data/ip-ranges.json`, one per published file (GPTBot, OAI-SearchBot, ChatGPT-User, PerplexityBot, Perplexity-User, and the Anthropic, Google and Bing lists), refreshed by a scheduled script. The evidence names the matched list. Extra ranges can be added at runtime |
| Classifier logic | Working | Layered: known facts and verified identities first (fast path), then weighted evidence scoring. Labels only when the top class is clear; otherwise `unknown` |
| Reverse-DNS verification | Working | Forward-confirmed, with timeout and cache. Runs for declared crawlers that publish it (Googlebot, Bingbot, Applebot, Amazonbot, DuckDuckBot, YandexBot, Baiduspider) when the IP is not already in a published range |
| ASN / datacenter IP detection | Working | Offline iptoasn.com table loaded in memory, plus a list of hosting and VPN networks. Needs the table file; see [Configuration](docs/CONFIGURATION.md) |
| AI referrer tracking | Working | Referrer host, `utm_source` and, for Android in-app browsers, the app package in `X-Requested-With`, with "Humans from AI answers" and a traffic-mix panel on the dashboard |
| AI vendor registry | Working | 19 vendors with all five modes listed (agent, app or gap), including vendors that publish no IP ranges. AI referrers, `utm_source` values and app packages are derived from it. Declared agents are stored with their vendor and mode. See [docs/VENDORS.md](docs/VENDORS.md) |
| Client environment and in-app browsers | Working | OS, browser, mobile and in-app status (with the app name when known) stored on each event, separate from the actor label. User-Agent versus client-hint checks feed the evidence. "Humans from AI answers" is broken down by platform and by app. iOS in-app browsers are detected but the app is only named when it adds its own User-Agent token |
| Evidence scoring | Working | Hand-set weights (`packages/classifier/src/scoring/evidence.ts`). Scores are heuristic, not calibrated probabilities |
| Known-facts cache | Working | Database table merged over bundled defaults, refreshed every 60 s, edited through `/api/v1/admin/known-facts` |
| Agent test harness | Working | `packages/harness`: 148 matrix cells (106 vendor and control cells across 13 vendors, 5 modes and 5 platforms, plus 38 shortcut-removing controls and 4 claim and undeclared-crawler cells), a test site with the real middleware and sensor, simulated and Playwright drivers, a `serve` mode for real agents, and a labeled JSONL dataset. One small real-agent run recorded (39 visits, 6 December 2026, mostly remote-desktop sessions; see the runbook for findings). Records carry why a network lookup failed and forwarding counts. The runbook is [docs/REAL_AGENT_RUNS.md](docs/REAL_AGENT_RUNS.md) and `harness inspect` reads the results. See [docs/HARNESS.md](docs/HARNESS.md) |
| Session-level classification | Working | Events from the same site, masked IP and User-Agent with no gap over 30 minutes form a session. The session label is judged from all its events (timing, crawl width, robots.txt, JS and interaction across pages) and revised as events arrive, with a revision history. Request labels are never changed. Measured on simulated multi-page visits (`harness sessions`, DEC-023 to DEC-026): 76.2% correct, the same as the first request, with 39 wrong labels withdrawn to `unknown` on a sensor site; the three issues it found are fixed (DEC-024 to DEC-026); not measured on real agents |
| Signed agent requests (Web Bot Auth) | Working | HTTP Message Signatures (RFC 9421) with Ed25519 keys. Parsing and the signature base are pure (`packages/classifier/src/web-bot-auth.ts`); the server fetches key directories only for known Signature-Agent origins (bundled: ChatGPT agent and Google-Agent; more through the `signature_agent` known fact) and checks the signature. Google-Agent is also recognized by its documented User-Agent (`unverified` when unsigned, DEC-031). A valid signature labels the request as that agent, `verified`, whatever its User-Agent or IP. A nonce used twice inside its window is a replay (`replayed`, counted as failed); the table is in memory per instance, or shared through Redis when `REDIS_URL` is set (DEC-029, DEC-035). Needs a server-side integration, which now forwards the `Host` header. No real signed traffic recorded yet |
| Review queue and learning loop | Working | Phase 2 |
| TLS / HTTP2 fingerprints via CDN connectors | Built, untested on live accounts | The Cloudflare Worker wrapper, and header recipes for Fastly and Akamai, deliver JA4, JA3, HTTP/2 fingerprint, TLS version and ALPN. Values are format-checked, stored on the event, queued for review when unsure and non-browser or datacenter, and an approved fingerprint becomes a known fact. They carry no scoring weight. Tested on fixtures only, no live CDN account (DEC-033, [docs/EDGE.md](docs/EDGE.md)) |
| Streaming pipeline and analytics database | Built, untested at load | Optional Redis Streams queue with a worker (`INGEST_MODE=queue`, off by default because queued jobs hold unmasked IPs; the owner has to accept that, DEC-036), session creation serialized per visitor (DEC-034), and an optional ClickHouse copy of stored events (DEC-037). Dashboard reads still use the main database. Tested against a real Redis and a local HTTP stand-in for ClickHouse, not under load and not against a real ClickHouse |
| Decision model (System One) | Built, off by default | Trees (in process), any `/v1/systemone` server or the Gemini Decisions API, asked only about requests evidence scoring decided. Shadow mode records answers without changing labels. No default model yet (DEC-039) |

**Known limitation of the current classifier:** a browser-based AI agent that runs a real browser, hides automation flags and connects from a residential or mobile IP still looks like a person. Agents that connect from an AI vendor's published range or from a datacenter are now scored as agents or automation. Declared crawlers such as GPTBot, ClaudeBot and PerplexityBot are verified by IP range or reverse DNS. Google-Agent is recognized by its documented User-Agent and is `unverified` when unsigned and outside a bundled Google range. Agents that sign their requests (ChatGPT agent, some Google-Agent requests) are verified by signature when a server-side integration is installed. Session judgment and the sensor checks (DEC-021) are built, session judgment has been measured on simulated multi-page visits only, and neither has been measured on real agents, and no sensor check can separate an agent in the person's own browser from that person. Real-agent runs ([docs/REAL_AGENT_RUNS.md](docs/REAL_AGENT_RUNS.md)) and edge fingerprints (Phase 3) target the remaining gap.

---

## Roadmap

### Phase 1: Evidence foundation (works with existing middleware)
- [x] Replace the fixed rule chain with an evidence-scoring classifier that combines signals instead of stopping at the first match.
- [x] ASN lookup and datacenter versus residential IP detection.
- [x] Forward-confirmed reverse-DNS verification for crawlers that support it (Googlebot, Bingbot, Applebot, and others).
- [x] AI referrer and UTM tracking, with "humans from AI answers" as its own dashboard metric.
- [x] Forward more request headers from middleware for consistency checks.
- [x] Store known facts (signatures, IP ranges, verified identifiers) in a cache the classifier can update without a code release.

### Phase 2: Sessions and ground truth
All items below are built. What remains is measurement on real agents (runbook in [docs/REAL_AGENT_RUNS.md](docs/REAL_AGENT_RUNS.md)) and the follow-ups in [ROADMAP.md](ROADMAP.md).

- [x] Session-level classification with label revision over time.
- [x] Verification of signed agent requests (HTTP Message Signatures / Web Bot Auth).
- [x] Review queue in the dashboard for new identifiers and low-confidence sessions, feeding the known-facts cache and training data.
- [x] Agent test harness: run known agents against test sites to produce labeled traffic. Cover the full matrix of vendor x mode (training crawl, user fetch, browser agent, link click from the AI app) x client platform (Android, iOS, Windows, macOS, Linux), and record what each tier sees. See [docs/HARNESS.md](docs/HARNESS.md). Simulated and Playwright runs work today; runs with real vendor agents use `harness serve` and are still to be done.
- [x] In-app browser detection: Android WebView (`; wv)` User-Agent token, `X-Requested-With` app package where sent), iOS in-app browsers (no reliable marker, so referrer and `utm_source`), and social app tokens (FBAN/FBAV, Instagram). Store the app as its own field.
- [x] Client environment fields: store OS, browser and in-app status separately from the actor label, use them for consistency checks (User-Agent platform versus client hints and other headers), and break down "humans from AI answers" by platform and app on the dashboard.
- [x] Vendor coverage as data: known-fact sets for every major AI vendor, including those that publish no IP ranges (several Chinese and European labs), with each vendor's modes listed separately. See [docs/VENDORS.md](docs/VENDORS.md): 19 vendors, with search index crawls as a fifth mode.
- [x] Early decision-model pilot, framework and gradient-boosted baseline: `harness pilot-export` writes a feature table from harness records, and `packages/harness/pilot/evaluate.py` trains gradient-boosted trees and logistic regression with whole vendors held out and compares them with the evidence-scoring classifier on accuracy, calibration and latency. See [docs/DECISION_MODELS.md](docs/DECISION_MODELS.md#pilot-results-phase-2). It is a report only: no default model is chosen and the classifier is unchanged.
- [x] Run the Google Gemini Decisions API through the pilot framework, zero-shot, on harness traffic only (free-tier requests may be used by Google, so no customer traffic). It scored 65.0% against 66.5% for evidence scoring. See [docs/DECISION_MODELS.md](docs/DECISION_MODELS.md). Re-run it on real-agent harness records once they exist.
- [x] Additional browser-sensor checks: three environment checks sent as booleans (navigator object unmodified, languages present, window metrics consistent) and a plugin check on desktop Chrome, all on by default; two scored pointer checks (speed variation, click with no pointer path) and a recorded path straightness, which need `data-enable-behavior`; and a JS timing number that is recorded but not scored (DEC-021). On harness data they move simulated scripted-pointer agents from `human_browser` to `unknown` (25 events) and change nothing else. See [docs/HARNESS.md](docs/HARNESS.md#sensor-checks-phase-2-item-8).

### Phase 3: Edge signals and scale
- [x] CDN connectors (Cloudflare, Fastly, Akamai) for TLS and HTTP/2 fingerprints. Built and fixture-tested; live-account testing is still to do ([docs/EDGE.md](docs/EDGE.md)). TLS fingerprints enter the review queue under the DEC-016 rule.
- [x] Streaming ingestion (queue) and an analytics database (ClickHouse or similar). Built and tested against a local Redis; load testing, a real ClickHouse and moving dashboard reads to it are still to do. The queue is opt-in and its privacy cost is an owner decision (DEC-036). Serialized session creation, a shared Web Bot Auth nonce table and Redis rate limits cover multi-instance setups.
- [x] Live dashboard updates and integration-tier reporting per site (DEC-038). The tier is recorded on each event at ingestion; events stored before this change show as "no tier recorded".

### Phase 4: Learning and enterprise readiness
- [x] Decision model (System One) behind one interface: in-process gradient-boosted trees, any `/v1/systemone` server, or the Gemini Decisions API (remote backends need an explicit opt-in). Off by default and shadow mode first, because neither model beat evidence scoring on the synthetic harness data; the default is chosen once real labeled traffic exists (DEC-039). Fine-tuning is still to do.
- [x] Calibrated probabilities: the exporter fits and measures a calibration with whole groups held out, and `DECISION_MODEL_CONFIDENCE=model` replaces heuristic confidence with it (`confidenceType: calibrated`). Off by default: on the synthetic harness data the calibrated tree model does little better than the majority class, so confidence stays heuristic until real labeled traffic shows otherwise (DEC-040).
- [x] Accuracy per integration tier: `harness accuracy` reports it per provenance and true class with cell-level confidence intervals, and [docs/ACCURACY.md](docs/ACCURACY.md) publishes it. The published numbers come from simulated harness traffic and are labeled as such; figures for real traffic wait for confirmed real-agent runs (DEC-041). Tier 3 is not measured yet.
- [x] SSO / RBAC: viewer, analyst and admin roles; site-scoped API tokens; SSO through an identity-aware proxy that forwards a signed JWT; an audit log of admin-API changes (DEC-042).
- [x] Data exports to warehouses: an NDJSON or CSV download and an hourly upload to S3-compatible storage that BigQuery, Snowflake and others load (DEC-043, [docs/EXPORTS.md](docs/EXPORTS.md)). Alerting: count, share and spike rules sent to webhooks or Slack, with counts only (DEC-044, [docs/ALERTS.md](docs/ALERTS.md)). Neither has been tested against a real provider yet.

[ROADMAP.md](ROADMAP.md) lists the foundation work already completed and a backlog of items outside these phases.

---

## Quick Start

Requires Node.js 20 or later.

```bash
npm install
```

Create the dashboard's environment file. The defaults use a local SQLite database. Replace the placeholder keys before any real deployment.

```bash
cp apps/dashboard/.env.example apps/dashboard/.env
```

```bash
npm run db:generate --workspace=@trafficpulse/dashboard
```

```bash
npm run db:push --workspace=@trafficpulse/dashboard
```

Optional: load the isolated demo dataset.

```bash
npm run db:seed --workspace=@trafficpulse/dashboard
```

Start the dashboard in development mode:

```bash
npm run dev
```

For Docker and production deployment, see [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md).

---

## Integrations

### Browser sensor (Tier 1)

```html
<script defer
  src="https://your-trafficpulse-instance.com/trafficpulse.js"
  data-site-id="YOUR_SITE_ID"
  data-respect-dnt="true"
></script>
```

- Respects Do Not Track and Global Privacy Control by default.
- `window.TrafficPulse.optOut()` stops tracking for the visitor.
- Behavioral signals (mouse and scroll entropy, pointer path shape, click check, WebGL renderer) are off unless you add `data-enable-behavior="true"`. The older `data-disable-biometrics="false"` still works but is deprecated.
- Each page view carries an idempotency key, so a visit is not counted twice.

### Next.js middleware (Tier 2)

```typescript
// middleware.ts
import { withTrafficPulse } from '@trafficpulse/middleware';

export default withTrafficPulse({
  siteId: process.env.TRAFFICPULSE_SITE_ID!,
  apiKey: process.env.TRAFFICPULSE_API_KEY!,
  apiHost: 'https://analytics.yourcompany.com',
});

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
```

### Express (Tier 2)

```javascript
const express = require('express');
const { createTrafficPulseMiddleware } = require('@trafficpulse/middleware');

const app = express();

app.use(createTrafficPulseMiddleware({
  siteId: process.env.TRAFFICPULSE_SITE_ID,
  apiKey: process.env.TRAFFICPULSE_API_KEY,
  apiHost: 'http://localhost:3000',
  // Set only if a trusted proxy in front of your app sets X-Forwarded-For.
  // trustForwardedFor: true,
}));
```

### Cloudflare Workers (Tier 2)

```typescript
import { trafficPulseWorker } from '@trafficpulse/middleware';

export default {
  fetch: trafficPulseWorker(async (request, env, ctx) => {
    return new Response('OK');
  }, {
    siteId: 'YOUR_SITE_ID',
    apiKey: 'YOUR_API_KEY',
    apiHost: 'https://analytics.yourcompany.com',
  }),
};
```

Runnable samples are in [examples/](examples/). All configuration options are in [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

---

## Classification Output

Each classified event carries these fields.

| Field | Values | Meaning |
| :--- | :--- | :--- |
| `actorType` | `human_browser`, `ai_crawler`, `ai_agent`, `search_crawler`, `automation_tool`, `unknown` | What kind of client made the request |
| `verificationStatus` | `verified`, `claimed`, `inferred`, `unverified`, `unknown` | `verified`: IP is in the vendor's published range, reverse DNS is forward-confirmed, or the request carries a valid Web Bot Auth signature from a known agent. `claimed`: identity declared but not checked. `inferred`: supported by browser or header signals. `unverified`: declared identity failed the IP, reverse-DNS or signature check |
| `activityType` | `page_view`, `content_fetch`, `api_query`, `unknown` | What the client appeared to be doing |
| `confidence` | `0.00` to `1.00` | Heuristic strength of the evidence |
| `evidence` | list of strings | The signals that produced the label |

| `decidedBy` | `fast_path`, `evidence_scoring`, `decision_model` | Which layer made the decision: a known fact or verified identity, the weighted evidence, or the optional decision model (off by default, DEC-039) |
| `scores` | object of class to `0.00`-`1.00` | Evidence-scoring output per class, stored with the event. Only set when evidence scoring ran |
| `referralType` | `ai_answer`, `search`, `social`, `other`, `direct` | Where the visit came from, based on the referrer host and `utm_source` |
| `referralSource` | string, for example `chatgpt` or `perplexity` | The named source when it is known |
| `asn`, `networkType` | number; `datacenter`, `vpn_proxy`, `residential_or_mobile`, `unknown` | The visitor IP's network, from the ASN table |

A visitor is counted as a human from an AI answer when `actorType` is `human_browser` and `referralType` is `ai_answer`.

Each event also belongs to a session (`sessionId`). The session has its own label (`actorType`, `confidence`, `decidedBy`, evidence) that is revised as more events arrive; past labels are kept in its revision history. The ingestion response returns `sessionActorType` and `sessionRevised`.

---

## Security and Privacy

- **Tenant isolation:** events and aggregates are scoped by `siteId`.
- **Validation:** oversized payloads get `413`. Malformed payloads and timestamps outside `[-7 days, +24 hours]` get `400`.
- **Authentication:** server integrations use per-site API keys. Browser beacons must match the site's Origin, and keyless beacons can be disabled with `REQUIRE_API_KEY=true`.
- **Rate limiting:** token buckets per client IP and per site, with `429` and `Retry-After` when exceeded. Set `TRUST_PROXY=true` when running behind a proxy.
- **Spoof resistance:** the Express adapter ignores `X-Forwarded-For` unless explicitly told to trust it.
- **Error handling:** API errors never include stack traces or connection strings.
- **IP masking:** stored IPs have host bits removed (for example `192.168.1.0` or `2001:db8:1:2::`).
- **Health checks:** `GET /api/health` (readiness, checks the database) and `GET /api/health/liveness`.

Details: [docs/PRIVACY.md](docs/PRIVACY.md), [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md), [SECURITY.md](SECURITY.md).

---

## Testing

```bash
npm test
```

Each package also has its own suite, for example `npm run test --workspace=@trafficpulse/classifier`.

The classifier includes unit tests for scoring, referral detection, reverse DNS and the ASN table, and a regression suite of 19 labeled fixtures in `packages/classifier/tests/evaluation.test.ts`. These fixtures were written alongside the classifier to lock in intended behavior. **They are not an accuracy benchmark.** Harness measurements per integration tier are in [docs/ACCURACY.md](docs/ACCURACY.md); they come from simulated traffic and say so. No accuracy on real-world traffic is claimed until the classifier is measured against labeled real traffic. See [docs/EVALUATION.md](docs/EVALUATION.md).

---

## Documentation

- [Architecture](docs/ARCHITECTURE.md): monorepo layout and request flow.
- [Decision models](docs/DECISION_MODELS.md): the reference decision model, how to plug in your own, and the pilot results.
- [Configuration](docs/CONFIGURATION.md): environment variables and middleware options.
- [Self-hosting](docs/SELF_HOSTING.md): Docker and production deployment.
- [Privacy](docs/PRIVACY.md): data inventory, masking, retention and opt-out.
- [Threat model](docs/THREAT_MODEL.md): trust boundaries and mitigations.
- [Performance](docs/PERFORMANCE.md): latency budgets and load testing.
- [Evaluation](docs/EVALUATION.md): regression suite and confidence limits.
- [Accuracy per integration tier](docs/ACCURACY.md): harness measurements, synthetic.
- [AI vendor coverage](docs/VENDORS.md): every major AI vendor with its five modes, generated from the vendor registry.
- [Edge connectors](docs/EDGE.md): TLS and HTTP/2 fingerprints from Cloudflare, Fastly and Akamai.
- [Agent test harness](docs/HARNESS.md): labeled traffic for the vendor x mode x platform matrix, and what each tier sees.
- [Decisions](docs/DECISIONS.md): recorded design decisions.
- [API spec](docs/openapi.yaml): OpenAPI definition of the ingestion API.

---

## Contributing and License

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

TrafficPulse is licensed under the [Apache License, Version 2.0](LICENSE).
Created and maintained by [Amal Nair](https://github.com/amalrn98) (@mythicavalon on Discord).
