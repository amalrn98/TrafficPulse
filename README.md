# TrafficPulse

<p align="center">
  <strong>Plug-in traffic intelligence for the agentic web: see how much of your site's traffic comes from AI crawlers, AI agents, people sent by AI answers, and ordinary human visitors.</strong>
</p>

<p align="center">
  <a href="https://github.com/amalrn98/TrafficPulse/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="License: Apache 2.0"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D20.0.0-green.svg" alt="Node Version"></a>
  <a href="https://github.com/amalrn98/TrafficPulse/actions/workflows/ci.yml"><img src="https://github.com/amalrn98/TrafficPulse/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI Status"></a>
</p>

> **Project status: early stage.** This README describes where TrafficPulse is going and states plainly what works today. The ingestion pipeline, middleware, browser sensor and dashboard work. The classifier is currently a rule-based first version. The dynamic, evidence-scoring classifier described below is the next body of work. See [Current State](#current-state) and [Roadmap](#roadmap).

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
- **Honest confidence.** Confidence scores are heuristic until they are measured against labeled real-world traffic. They are never presented as calibrated probabilities.
- **We can't see what happens after a fetch.** Detecting that an AI company's crawler fetched a page shows retrieval. It does not show whether the content was used for training, stored, or discarded.
- **Privacy by default.** No keystrokes, form values or raw inputs are ever collected. Behavioral signals are opt-in. Stored IPs are partially masked.

---

## Target Architecture

### The classifier: known facts plus combined evidence

Detection should not rely on one signal. A single header is easy to fake, but a combination of signals is much harder to fake. The target classifier has four layers.

```mermaid
flowchart TD
    Req[Incoming request or session] --> Fast

    subgraph L1["Layer 1: Fast path (known facts)"]
        Fast["Known bot signatures<br/>Vendor-published IP ranges<br/>Reverse-DNS verification<br/>Signed agent requests (Web Bot Auth)"]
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

    Session --> Result

    subgraph L4["Layer 4: Learned weights"]
        Learn["Signal weights tuned on labeled traffic<br/>(verified bots, known humans, test-harness agents)"]
    end

    Learn -.->|Updates weights| Score
    Learn -.->|Updates weights| Session

    Result["Classification<br/>actor type, verification status, confidence, evidence list"]
```

1. **Fast path.** Known facts that are cheap to check and close to certain: known crawler names, published vendor IP ranges, forward-confirmed reverse DNS (the method Google and Bing recommend), and cryptographically signed agent requests. This settles most declared crawler traffic almost instantly.
2. **Evidence scoring.** Every other signal adds or removes evidence instead of ending the decision early. A Chrome User-Agent with a Python TLS fingerprint and a cloud-provider IP adds up to strong evidence of automation, even though each signal is weak on its own.
3. **Session judgment.** Some agents look human on the first request and only show their pattern over several. Session-level analysis looks at crawl path, timing, asset loading and interaction, and can revise a label later.
4. **Learned weights.** Weights start hand-set and are later tuned against labeled data. Label sources include verified bots (certain bot examples), logged-in users who complete purchases (near-certain humans), and a test harness that runs known agents (browser-use, Playwright, agent-mode browsers) against test sites.

### Integration tiers

The strongest signals are not visible everywhere. TLS handshakes, for example, end at the CDN or load balancer, so application code never sees them. TrafficPulse therefore supports several integration levels, and the dashboard shows which tier each site uses so readers know how much to trust the numbers.

| Tier | How you install it | Signals available | Expected strength |
| :--- | :--- | :--- | :--- |
| **1. Browser sensor** | One `<script>` tag | JS execution, automation flags, opt-in interaction signals, referrer | Good for humans, weak on agents and non-JS crawlers |
| **2. App middleware** | Next.js, Express or Cloudflare Workers package | Full headers, client IP, ASN, reverse DNS, non-JS crawlers | Medium |
| **3. CDN / edge connector** *(planned)* | Connect Cloudflare, Fastly or Akamai logs or bot fields | TLS (JA3/JA4) and HTTP/2 fingerprints, full request logs | Strong |

Tiers can be combined. A site running tiers 1 and 2 gets both server-side and browser-side evidence for the same visit.

### Data pipeline

```mermaid
flowchart LR
    Sources["Browser sensor<br/>Middleware<br/>CDN connectors"] --> Ingest["Ingestion API<br/>auth, validation, rate limits"]
    Ingest --> Classify["Classifier<br/>layers 1-3"]
    Classify --> Store[(Event store)]
    Store --> Dash["Live dashboard"]
    Store --> Export["Exports<br/>warehouse, API"]
```

Today the event store is SQLite or PostgreSQL through Prisma. Enterprise volumes (millions of events per day) and live session reclassification will need a message queue and an analytics database such as ClickHouse. That change is planned for Phase 3.

### Dashboard: what customers see

- **Traffic mix over time:** AI crawlers, AI agents, search crawlers, automation, humans from AI answers, other humans, unknown.
- **Top actors:** which crawlers and agents visit, how often, and whether their identity was verified.
- **AI referral traffic:** humans arriving from ChatGPT, Perplexity, Gemini, Copilot and similar sources.
- **Content exposure:** which pages AI systems fetch most.
- **Evidence view:** for any classified visit, the signals that produced the label.
- **Confidence and coverage:** the share of traffic labeled `unknown`, and which integration tiers are active.

---

## Current State

This table describes the code in this repository today.

| Area | Status | Notes |
| :--- | :--- | :--- |
| Ingestion API (`POST /api/v1/events`) | Working | Schema validation, 64 KB limit, idempotency keys, per-IP and per-site rate limits, API key and Origin checks |
| Middleware (Next.js, Express, Cloudflare Workers) | Working | Non-blocking, fail-open, bounded retries |
| Browser sensor (`trafficpulse.js`) | Working | ~1.8 KB gzipped, honors DNT and GPC, opt-out API, opt-in behavioral signals |
| Dashboard | Working | Timeseries, top actors, robots.txt preset generator |
| Storage | Working | SQLite or PostgreSQL via Prisma, retention pruning, tenant isolation by `siteId` |
| Operations | Working | Health and liveness probes, Prometheus metrics, Docker image |
| Known bot signatures | Working | 38 hand-maintained User-Agent patterns in `packages/classifier/src/signatures.ts` |
| Vendor IP range verification | Working | Static list in `packages/classifier/data/ip-ranges.json`, refreshed by a scheduled script |
| Classifier logic | **First version** | A fixed chain of rules with constant confidence values. Browser-like traffic that passes those rules is labeled human |
| Reverse-DNS verification | Not started | Phase 1 |
| ASN / datacenter IP detection | Not started | Phase 1 |
| AI referrer tracking | Not started | Phase 1 |
| Evidence scoring | Not started | Phase 1 |
| Session-level classification | Not started | Phase 2 |
| Signed agent requests (Web Bot Auth) | Not started | Phase 2 |
| TLS / HTTP2 fingerprints via CDN connectors | Not started | Phase 3 |
| Streaming pipeline and analytics database | Not started | Phase 3 |
| Learned weights | Not started | Phase 4 |

**Known limitation of the current classifier:** browser-based AI agents that run a real browser and hide automation flags are usually labeled `human_browser`. Declared crawlers such as GPTBot, ClaudeBot and PerplexityBot are handled well. Closing the gap for undeclared agents is the main goal of the roadmap.

---

## Roadmap

### Phase 1: Evidence foundation (works with existing middleware)
- [ ] Replace the fixed rule chain with an evidence-scoring classifier that combines signals instead of stopping at the first match.
- [ ] ASN lookup and datacenter versus residential IP detection.
- [ ] Forward-confirmed reverse-DNS verification for crawlers that support it (Googlebot, Bingbot, Applebot, and others).
- [ ] AI referrer and UTM tracking, with "humans from AI answers" as its own dashboard metric.
- [ ] Forward more request headers from middleware for consistency checks.

### Phase 2: Sessions and ground truth
- [ ] Session-level classification with label revision over time.
- [ ] Verification of signed agent requests (HTTP Message Signatures / Web Bot Auth).
- [ ] Agent test harness: run known agents against test sites to produce labeled traffic.
- [ ] Additional browser-sensor checks (JS execution timing, environment consistency).

### Phase 3: Edge signals and scale
- [ ] CDN connectors (Cloudflare, Fastly, Akamai) for TLS and HTTP/2 fingerprints.
- [ ] Streaming ingestion (queue) and an analytics database (ClickHouse or similar).
- [ ] Live dashboard updates and integration-tier reporting per site.

### Phase 4: Learning and enterprise readiness
- [ ] Learn signal weights from labeled traffic and publish measured accuracy per integration tier.
- [ ] SSO / RBAC, data exports to warehouses, alerting.

The older milestone list in [ROADMAP.md](ROADMAP.md) predates this plan and will be merged into it.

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
- Behavioral signals (mouse and scroll entropy, WebGL renderer) are off unless you add `data-enable-behavior="true"`. The older `data-disable-biometrics="false"` still works but is deprecated.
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
| `verificationStatus` | `verified`, `claimed`, `inferred`, `unverified`, `unknown` | `verified`: IP is in the vendor's published range. `claimed`: identity declared but not checked. `inferred`: supported by browser or header signals. `unverified`: declared identity failed the IP check |
| `activityType` | `page_view`, `content_fetch`, `api_query`, `unknown` | What the client appeared to be doing |
| `confidence` | `0.00` to `1.00` | Heuristic strength of the evidence |
| `evidence` | list of strings | The signals that produced the label |

Planned additions: a `referralSource` field for AI-referred humans and a session-level label that can be revised over time.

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

The classifier includes a regression suite of 19 labeled fixtures in `packages/classifier/tests/evaluation.test.ts`. These fixtures were written alongside the classifier to lock in intended behavior. **They are not an accuracy benchmark.** No accuracy figures will be published until the classifier is measured against labeled real-world traffic (Phase 4). See [docs/EVALUATION.md](docs/EVALUATION.md).

---

## Documentation

- [Architecture](docs/ARCHITECTURE.md): monorepo layout and request flow.
- [Configuration](docs/CONFIGURATION.md): environment variables and middleware options.
- [Self-hosting](docs/SELF_HOSTING.md): Docker and production deployment.
- [Privacy](docs/PRIVACY.md): data inventory, masking, retention and opt-out.
- [Threat model](docs/THREAT_MODEL.md): trust boundaries and mitigations.
- [Performance](docs/PERFORMANCE.md): latency budgets and load testing.
- [Evaluation](docs/EVALUATION.md): regression suite and confidence limits.
- [Decisions](docs/DECISIONS.md): recorded design decisions.
- [API spec](docs/openapi.yaml): OpenAPI definition of the ingestion API.

---

## Contributing and License

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

TrafficPulse is licensed under the [Apache License, Version 2.0](LICENSE).
Created and maintained by [Amal Nair](https://github.com/amalrn98) (@mythicavalon on Discord).
