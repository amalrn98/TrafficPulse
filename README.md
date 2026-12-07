# TrafficPulse

<p align="center">
  <strong>Measure how much of your site's traffic comes from AI crawlers, AI agents, scripts, people sent by AI answers, and ordinary visitors.</strong>
</p>

<p align="center">
  <a href="https://github.com/amalrn98/TrafficPulse/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="License: Apache 2.0"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D20.0.0-green.svg" alt="Node Version"></a>
  <a href="https://github.com/amalrn98/TrafficPulse/actions/workflows/ci.yml"><img src="https://github.com/amalrn98/TrafficPulse/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI Status"></a>
</p>

TrafficPulse is a self-hosted analytics service. You add a script tag, a middleware package or a CDN worker to your site. Every request is classified on the server, and a dashboard shows the traffic mix: which AI systems read your pages, how many visits are agents acting for a user, how many people arrive from ChatGPT, Perplexity or Gemini answers, and how much traffic it cannot classify with confidence.

It is built for marketing, content and data teams who want to **measure** this traffic. Bot-management products (Cloudflare, Akamai, DataDome, HUMAN) detect much of it too, but they are built to block it.

**Status: version 0.1.0, not released. Active development stopped on 7 December 2026.** Everything described below is built and tested. The classifier has been measured on simulated traffic and on two small runs of real agents; it has not been measured on a production site. See [What has been measured](#what-has-been-measured), [Known limits](#known-limits) and the closing [project summary](docs/PROJECT_SUMMARY.md).

---

## Contents

- [What it reports](#what-it-reports)
- [How a request is classified](#how-a-request-is-classified)
- [How an event moves through the system](#how-an-event-moves-through-the-system)
- [What has been measured](#what-has-been-measured)
- [Known limits](#known-limits)
- [Quick start](#quick-start)
- [Integrations](#integrations)
- [Optional features](#optional-features)
- [Classification output](#classification-output)
- [Security and privacy](#security-and-privacy)
- [Testing](#testing)
- [Documentation](#documentation)

---

## What it reports

Each request gets one of six labels:

| Label | Examples |
| :--- | :--- |
| `ai_crawler` | GPTBot, ClaudeBot, CCBot, Bytespider, Meta-ExternalAgent |
| `ai_agent` | ChatGPT-User, Perplexity-User, OAI-SearchBot, ChatGPT agent, Google-Agent |
| `search_crawler` | Googlebot, Bingbot, Applebot |
| `automation_tool` | Python and Node HTTP clients, curl, Selenium, headless or driven browsers, cloud browser services |
| `human_browser` | A person in a browser, including in-app browsers |
| `unknown` | The evidence is weak or conflicting, so no label is forced |

On top of the label, each event records how the identity was checked (`verified`, `claimed`, `inferred`, `unverified`), the evidence that produced the label, the AI vendor and mode for declared AI traffic, the network type, the client environment (OS, browser, in-app browser and app), and the referral source. A person who clicks a link in an AI answer counts as a **human from an AI answer**.

The dashboard shows:

- the traffic mix over time, with `unknown` shown openly;
- top crawlers and agents, and whether their identity was verified;
- humans from AI answers, by source, platform and app;
- declared AI agents by vendor and mode, and signed agent requests by outcome;
- the evidence behind any single event;
- a review queue of new identifiers and unsure sessions;
- which integration tiers each site sends events through.

The data is also available through the analytics API, an NDJSON or CSV export, an hourly upload to S3-compatible storage, webhook alerts, and an optional ClickHouse copy.

---

## How a request is classified

The classifier is in `packages/classifier` and is a pure function: `classify()` does no I/O, so the same code runs in the ingestion API, in Express or Next.js middleware, and in Cloudflare Workers. Network lookups run on the server first and are passed in. The label the server computes is the one stored; anything a client says about itself is discarded.

```mermaid
flowchart TD
    In["Event from sensor, middleware or CDN worker<br/>User-Agent, forwarded headers, client IP,<br/>sensor signals, optional TLS fingerprint"]

    subgraph ENR["Enrichment on the server (lib/enrichment.ts)"]
        direction LR
        E1["ASN and network type<br/>iptoasn table + hosting list<br/>datacenter / vpn_proxy / residential"]
        E2["Reverse DNS, forward-confirmed<br/>only for crawlers that publish it"]
        E3["Web Bot Auth signature<br/>RFC 9421, Ed25519, known key directories,<br/>nonce replay check"]
        E4["Referral source<br/>referrer host, utm_source,<br/>Android app package"]
    end

    In --> ENR --> F

    subgraph L1["Layer 1: fast path (classifier.ts)"]
        F{"In order, first match wins:<br/>1a IP range or ASN approved in review<br/>1b valid Web Bot Auth signature<br/>1c declared identity: ~50 User-Agent signatures<br/>    + approved tokens, checked against the<br/>    vendor's published IP list or reverse DNS<br/>1d TLS fingerprint approved in review"}
    end

    F -->|"match: label + verified / claimed / unverified<br/>confidence capped by tier (verified 0.95)"| Out
    F -->|"no match"| S

    subgraph L2["Layer 2: evidence scoring (scoring/evidence.ts, combine.ts)"]
        S["Each signal adds hand-set weights per class:<br/>User-Agent shape, header and client-hint consistency,<br/>network type, AI or search vendor network,<br/>sensor checks (webdriver, navigator, window metrics,<br/>plugins, opt-in pointer checks)"]
        S --> SM["Softmax over 5 classes"]
        SM --> T{"top score >= 0.60<br/>and lead >= 0.15?"}
    end

    T -->|yes| Lab["Label = top class<br/>confidence heuristic"]
    T -->|no| Unk["Label = unknown"]

    Lab --> M
    Unk --> M

    subgraph L4["Layer 4: decision model (optional, lib/decision.ts)"]
        M{"DECISION_MODEL set?<br/>tree / systemone / gemini<br/>asked only when Layer 2 decided"}
        M -->|"off (default)"| Keep["Keep evidence label"]
        M -->|"shadow"| Rec["Store model answer,<br/>keep evidence label"]
        M -->|"unknown_only"| Dec["Model may label what<br/>Layer 2 left unknown"]
        M -->|"open"| Dec2["Model may change any label<br/>not set by hard evidence"]
    end

    Keep --> Out
    Rec --> Out
    Dec --> Out
    Dec2 --> Out

    Out["Stored event: actorType, verificationStatus,<br/>confidence, evidence list, decidedBy, scores"]

    Out --> Sess

    subgraph L3["Layer 3: session judgment (session.ts, lib/sessions.ts)"]
        Sess["Session = site + masked IP + User-Agent, 30 min gap<br/>Request scores averaged + session evidence:<br/>robots.txt, metronomic timing, fast page rate,<br/>no JS on a sensor site (3+ pages), interaction<br/>across pages, JS without interaction, wide crawl<br/>A verified request decides. Cap 0.85 otherwise"]
    end

    Sess --> SL["Session label, revised as events arrive,<br/>with revision history. Request labels never change"]
    Sess --> RQ["Review queue: unsure non-browser User-Agents<br/>and datacenter networks after 5 requests;<br/>unsure sessions with 3+ requests"]
    RQ -->|"approved by a person"| KF[("Known facts<br/>reloaded every 60 s")]
    KF -.-> F
```

The rules behind the diagram:

- **Hard evidence wins.** An IP inside a vendor's published range, a forward-confirmed reverse DNS name or a valid signature decides the label, and nothing later overrides it.
- **A declared identity is not trusted on its own.** A GPTBot User-Agent from an address outside OpenAI's published list is labeled `unverified`, with lower confidence.
- **No single weak signal decides.** A Chrome User-Agent with an automation flag from a cloud network adds up to automation; each of those alone does not.
- **`unknown` is an answer.** Below the 0.60 score or the 0.15 lead, the event is `unknown` and the dashboard counts it as such.
- **Confidence is heuristic.** It is capped by how the identity was checked and is not a measured probability. A calibrated mode exists for the decision model and is off until it is measured on real traffic.

---

## How an event moves through the system

```mermaid
flowchart TD
    subgraph SRC["Your site"]
        direction LR
        T1["Tier 1: browser sensor<br/>trafficpulse.js, ~3 KB gzipped<br/>beacon after load"]
        T2["Tier 2: middleware<br/>Next.js / Express / Workers<br/>fail-open, 2 retries"]
        T3["Tier 3: CDN worker or rule<br/>Cloudflare / Fastly / Akamai<br/>adds JA3, JA4, HTTP/2 fingerprint"]
    end

    T1 & T2 & T3 -->|"POST /api/v1/events"| A1

    subgraph API["Ingestion API (app/api/v1/events/route.ts)"]
        direction LR
        A1["64 KB limit, JSON parse,<br/>schema check, client labels dropped"] --> A2["Auth: site API key (SHA-256),<br/>or Origin match for keyless beacons"] --> A3["Rate limits per IP and per site<br/>memory, or Redis when REDIS_URL"]
    end

    A3 -->|"INGEST_MODE=inline (default)"| P1
    A3 -.->|"INGEST_MODE=queue<br/>answers 202"| Q[("Redis Streams<br/>holds unmasked IP")]
    Q -.->|"INGEST_WORKER=true"| P1

    subgraph P["Pipeline (lib/pipeline.ts)"]
        direction LR
        P1["Enrich + classify<br/>(diagram above)"] --> P2["Store event: IP masked<br/>to /24 or /64, idempotency key"] --> P3["Session judgment"] --> P4["Review queue counts"]
    end

    P2 --> DB[("SQLite or PostgreSQL via Prisma<br/>retention 90 days")]
    P2 -.->|"CLICKHOUSE_URL"| CH[("ClickHouse copy<br/>masked IP only")]
    P2 -.->|"LIVE_UPDATES=true"| SSE["Server-Sent Events<br/>to open dashboards"]

    DB --> DASH["Dashboard + analytics API<br/>viewer / analyst / admin,<br/>API tokens, SSO via proxy JWT"]
    DB --> DL["Export download<br/>NDJSON or CSV, up to 31 days"]
    DB -.->|"EXPORT_WORKER=true, hourly"| S3[("S3-compatible bucket<br/>gzipped NDJSON per hour")]
    DB -.->|"ALERT_WORKER=true, every minute"| WH["Webhook or Slack<br/>count / share / spike, counts only"]
    DASH -->|"review approvals"| KF[("Known facts")]
    KF -->|"reloaded every 60 s"| P1
```

Solid lines are always on. Dotted lines are optional and off by default; each is switched on by the setting on its label. Every optional sink fails open: if Redis, ClickHouse, the bucket or the webhook is down, ingestion still stores the event.

---

## What has been measured

All numbers below are from test traffic. None are from a production site.

**Real agents, run 2 (6 December 2026).** Two cloud services (TinyFish and Firecrawl) were driven by ChatGPT against a test site, and the visits went through the full pipeline with the Gemini Decisions API asked in shadow mode. 36 visits have a confirmed tool and mode:

| Tool and mode | Network | Page script ran | Visits | Evidence scoring said automation | Gemini said automation |
| :--- | :--- | :--- | ---: | ---: | ---: |
| TinyFish cloud browser | AWS | yes | 18 | 18 | 1 |
| Firecrawl cloud browser | residential proxy | yes | 6 | 6 | 6 |
| Firecrawl scrape | residential proxy | no | 6 | 0 | 6 |
| TinyFish fetch | AWS | no | 6 | 0 | 0 |
| **Total** | | | **36** | **24** | **13** |

When the page script runs, the classifier caught every automated browser. When it does not run and the request comes through a residential proxy, the request looks like a person to the classifier. Gemini catches that case and misses everything from AWS, so it is recorded but not used to decide labels. Classifier 3.6.0 adds a check that turns the TinyFish fetch pattern (AWS, no script, on a site with the sensor) into `automation_tool` after 30 seconds; this was checked on a synthetic replay, not on a new run. The full write-up, including the 45 visits without a confirmed source, is in [docs/REAL_AGENT_RUNS.md](docs/REAL_AGENT_RUNS.md).

**Real agents, run 1.** 39 visits, mostly remote-desktop sessions, with unconfirmed labels. Useful findings, no accuracy figure. Same document.

**Simulated traffic.** The agent test harness replays 148 cells (13 AI vendors, 5 modes, 5 platforms, plus controls) against a test site with the real middleware and sensor. Accuracy per integration tier is in [docs/ACCURACY.md](docs/ACCURACY.md). It measures the classifier against our own profiles of each vendor, so it is labeled synthetic and is not a claim about real traffic.

**Decision models.** Gradient-boosted trees and the Gemini Decisions API (zero-shot) were compared with evidence scoring on harness data: Gemini 65.0%, evidence scoring 66.5%. Neither model is the default. See [docs/DECISION_MODELS.md](docs/DECISION_MODELS.md).

---

## Known limits

- **An agent in a real browser on a home connection can look like a person.** If it hides the automation flags, runs the page script and connects from a residential or mobile network, no current signal separates it from its user.
- **No-script fetches through residential proxies look like people** to evidence scoring (run 2). Since classifier 3.6.0, a page view with no sensor beacon counts against a visitor only on hosting networks, because at home a person who blocks the script looks the same. `DECISION_MODEL_SCOPE=no_script_residential` can point the decision model at this traffic, in shadow mode.
- **The sensor checks target Chromium.** The sensor reports its engine, so a Chromium driver with a Firefox User-Agent is caught, but Firefox's own automation was called human in run 2 and has no check yet.
- **Retrieval is not use.** Seeing GPTBot fetch a page shows retrieval, not whether the content was trained on, stored or discarded.
- **Untested against live providers:** CDN connectors (fixtures only), S3 and warehouse loads, Slack and PagerDuty, real identity providers, ClickHouse, and the queue under load. Each has a local test.
- **No signed agent request** has been seen in real traffic yet, so signature verification is tested only with generated keys.

---

## Quick start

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

Optional: load the demo dataset. Demo rows are flagged `isDemo` and kept apart from real data.

```bash
npm run db:seed --workspace=@trafficpulse/dashboard
```

Start the dashboard in development mode:

```bash
npm run dev
```

For Docker, PostgreSQL and production settings, see [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md). For the network table that the datacenter check needs, see `ASN_DB_PATH` in [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

---

## Integrations

Use at least Tier 2. Most AI traffic never runs JavaScript, so a site with only the browser sensor does not see crawlers, fetchers or scripts. Tiers can be combined, and the dashboard shows which ones each site uses.

| Tier | Install | What it adds |
| :--- | :--- | :--- |
| 1. Browser sensor | One `<script>` tag | JavaScript ran, automation flags, environment checks, opt-in pointer signals, referrer |
| 2. Server middleware | Next.js, Express or Cloudflare Workers package | Every request including non-JS clients, full headers, client IP, network type, reverse DNS, signatures |
| 3. CDN connector | Cloudflare Worker, Fastly or Akamai rule ([docs/EDGE.md](docs/EDGE.md)) | TLS (JA3, JA4) and HTTP/2 fingerprints, TLS version, ALPN |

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
- Pointer, scroll and WebGL signals are off unless you add `data-enable-behavior="true"`. Keystrokes and form values are never collected.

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

The middleware does not wait for TrafficPulse before answering: events are sent in the background, and a failure is dropped after two retries. Runnable samples are in [examples/](examples/).

---

## Optional features

Everything here is off by default. Settings are listed in [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

| Feature | Turn on with | Notes |
| :--- | :--- | :--- |
| Queue and worker | `REDIS_URL`, `INGEST_MODE=queue`, `INGEST_WORKER=true` | Moves classification off the request. Queued jobs hold unmasked IPs until processed |
| Shared rate limits and replay table | `REDIS_URL` | For more than one dashboard instance |
| Live dashboard updates | `LIVE_UPDATES=true` | Server-Sent Events, with polling as a fallback |
| Decision model | `DECISION_MODEL=tree`, `systemone` or `gemini`; `DECISION_MODEL_MODE=shadow`, `unknown_only` or `open`; `DECISION_MODEL_SCOPE=no_script_residential` to ask it only about no-script home traffic | Remote backends also need `DECISION_MODEL_SEND_VISITOR_DATA=true` ([docs/DECISION_MODELS.md](docs/DECISION_MODELS.md)) |
| ClickHouse copy | `CLICKHOUSE_URL` | Dashboard reads still use the main database |
| Hourly export to object storage | `EXPORT_S3_*`, `EXPORT_WORKER=true` | [docs/EXPORTS.md](docs/EXPORTS.md) |
| Alerts | `ALERT_WORKER=true`, then rules through `/api/v1/admin/alerts` | [docs/ALERTS.md](docs/ALERTS.md) |
| SSO | `SSO_JWKS_URL`, `SSO_ISSUER`, `SSO_AUDIENCE`, `SSO_ROLE_MAP` | Behind an identity-aware proxy that forwards a signed JWT |

---

## Classification output

| Field | Values | Meaning |
| :--- | :--- | :--- |
| `actorType` | `human_browser`, `ai_crawler`, `ai_agent`, `search_crawler`, `automation_tool`, `unknown` | What kind of client made the request |
| `verificationStatus` | `verified`, `claimed`, `inferred`, `unverified`, `unknown` | `verified`: published IP range, forward-confirmed reverse DNS or a valid signature. `claimed`: declared, not checked. `inferred`: from browser or header signals. `unverified`: the declared identity failed a check |
| `confidence` | `0.00` to `1.00` | Heuristic strength of the evidence, capped by the verification status |
| `evidence` | list of strings | The signals that produced the label |
| `decidedBy` | `fast_path`, `evidence_scoring`, `decision_model` | Which layer decided |
| `scores` | class to `0.00`-`1.00` | Evidence-scoring output per class, when that layer ran |
| `activityType` | `page_view`, `content_fetch`, `api_query`, `unknown` | What the client appeared to be doing |
| `referralType`, `referralSource` | `ai_answer`, `search`, `social`, `other`, `direct`; for example `chatgpt` | Where the visit came from |
| `asn`, `networkType` | number; `datacenter`, `vpn_proxy`, `residential_or_mobile`, `unknown` | The visitor's network |

Each event also belongs to a session (`sessionId`) with its own label and revision history. The ingestion response returns `sessionActorType` and `sessionRevised`. The API is described in [docs/openapi.yaml](docs/openapi.yaml).

---

## Security and privacy

- **Tenant isolation:** events and aggregates are scoped by `siteId`; viewer and analyst tokens can be limited to sites.
- **Validation:** payloads over 64 KB get `413`; malformed payloads and timestamps outside `[-7 days, +24 hours]` get `400`.
- **Authentication:** server integrations use per-site API keys, stored hashed. Browser beacons must match the site's Origin, and keyless beacons can be turned off with `REQUIRE_API_KEY=true`.
- **Rate limiting:** per client IP and per site, with `429` and `Retry-After`.
- **Spoof resistance:** `X-Forwarded-For` is ignored unless you say a proxy sets it.
- **IP masking:** stored IPs have their host bits removed (`192.168.1.0`, `2001:db8:1:2::`).
- **No hidden collection:** no keystrokes, form values or raw input; pointer signals are opt-in; DNT and GPC are honored.
- **Outbound calls** (key directories, webhooks, decision-model APIs) have timeouts, size limits and no redirects. Webhook URLs must be public https addresses.
- **Retention:** events are pruned after `RETENTION_DAYS` (default 90).

Details: [docs/PRIVACY.md](docs/PRIVACY.md), [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md), [SECURITY.md](SECURITY.md).

---

## Testing

```bash
npm test
```

Each package also has its own suite, for example `npm run test --workspace=@trafficpulse/classifier`. CI runs the tests on Node 22, CodeQL and a Trivy scan on every pull request.

The classifier's regression suite (`packages/classifier/tests/evaluation.test.ts`) locks in intended behavior on labeled fixtures written alongside the code. It is not an accuracy benchmark; see [docs/EVALUATION.md](docs/EVALUATION.md).

---

## Documentation

| Topic | Document |
| :--- | :--- |
| Code layout and request flow | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| Settings | [docs/CONFIGURATION.md](docs/CONFIGURATION.md) |
| Docker and production | [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md) |
| AI vendors and their modes | [docs/VENDORS.md](docs/VENDORS.md) |
| CDN connectors | [docs/EDGE.md](docs/EDGE.md) |
| Decision models | [docs/DECISION_MODELS.md](docs/DECISION_MODELS.md) |
| Agent test harness | [docs/HARNESS.md](docs/HARNESS.md) |
| Real-agent runs | [docs/REAL_AGENT_RUNS.md](docs/REAL_AGENT_RUNS.md) |
| Accuracy per tier (synthetic) | [docs/ACCURACY.md](docs/ACCURACY.md) |
| Regression suite and confidence caps | [docs/EVALUATION.md](docs/EVALUATION.md) |
| Exports and alerts | [docs/EXPORTS.md](docs/EXPORTS.md), [docs/ALERTS.md](docs/ALERTS.md) |
| Privacy and threat model | [docs/PRIVACY.md](docs/PRIVACY.md), [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) |
| Performance | [docs/PERFORMANCE.md](docs/PERFORMANCE.md) |
| Design decisions | [docs/DECISIONS.md](docs/DECISIONS.md) |
| What is done and what is next | [ROADMAP.md](ROADMAP.md), [CHANGELOG.md](CHANGELOG.md) |
| State of the project at close | [docs/PROJECT_SUMMARY.md](docs/PROJECT_SUMMARY.md) |

---

## Contributing and license

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

TrafficPulse is licensed under the [Apache License, Version 2.0](LICENSE).
Created and maintained by [Amal Nair](https://github.com/amalrn98) (@mythicavalon on Discord).
