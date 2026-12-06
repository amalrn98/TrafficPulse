# TrafficPulse Architecture

TrafficPulse is designed as an evidence-based, privacy-first web traffic intelligence and bot governance platform for the agentic web.

## High-Level System Architecture

```
[ Clients & AI Agents ]
          |
          v
   +--------------+
   | Host Website | (Next.js / Express / Cloudflare Workers)
   +--------------+
          |
          |  (1) Local Classification (0 latency)
          |  (2) Fail-open Async Telemetry Dispatch
          v
+--------------------------------------------------------+
| TrafficPulse Dashboard & Ingestion Service             |
|                                                        |
|  +--------------------+      +----------------------+  |
|  | Schema Validation  | ---> | Rate Limiter         |  |
|  | & Sanitization     |      | (Memory or Redis)    |  |
|  +--------------------+      +----------------------+  |
|            |                                           |
|            v                                           |
|  +--------------------+      +----------------------+  |
|  | Enrichment +       |      | Privacy Layer        |  |
|  | Classifier         | ---> | IP Masking (/24, /64)|  |
|  +--------------------+      +----------------------+  |
|            |                                           |
|            v                                           |
|  +--------------------------------------------------+  |
|  | Persistent Storage (Prisma: PostgreSQL / SQLite)  |  |
|  +--------------------------------------------------+  |
+--------------------------------------------------------+
          |
          +---> Prometheus Exporter (/api/metrics)
          +---> Admin Analytics API & UI (/api/v1/analytics)
```

## Core Subsystems

### 1. Traffic Classifier (`@trafficpulse/classifier`)
`classify()` is synchronous and has no I/O, so it runs in Edge runtimes. It decides in two layers:
- **Fast path (known facts):** approved IP ranges and AS numbers, then declared identities (signatures, signed-agent headers, approved User-Agent tokens) checked against the vendor's published IP ranges or forward-confirmed reverse DNS.
- **Evidence scoring:** every other signal adds weight to one or more classes (human, AI agent, automation, AI crawler, search crawler): User-Agent shape, header consistency, AI or search vendor IP, network type, and browser-sensor signals. A softmax turns the totals into scores. The top class is used only when it is at least 0.60 and leads by at least 0.15; otherwise the label is `unknown`.
- **Confidence caps:** confidence never exceeds what the evidence tier allows (see [EVALUATION.md](EVALUATION.md)).
- **Client environment:** `describeClientEnvironment()` reads the OS, browser and in-app status from the User-Agent, `X-Requested-With` and client hints, and returns it on every result as `clientEnvironment`, separate from the actor label. In-app browsers are found by the Android WebView `; wv)` token, the app package in `X-Requested-With`, app tokens in the User-Agent (`FBAV/`, `Instagram`, ...) and the iOS WebView shape (WebKit without a `Safari/` token). Apps are known facts of kind `in_app`. Disagreements between the User-Agent and client hints (platform, mobile, engine version, a `HeadlessChrome` brand) become evidence.

The `@trafficpulse/classifier/server` entry holds Node-only lookups that the ingestion API runs before `classify()` and passes in as `meta.enrichment`:
- `AsnDatabase` and `describeNetwork`: IP to AS number and network type from the iptoasn.com table.
- `RdnsVerifier`: forward-confirmed reverse DNS with timeouts, a cache and a concurrency limit.

`KnownFacts` is an immutable snapshot of the bundled defaults merged with facts from the database. The dashboard's `KnownFactsStore` rebuilds it every `KNOWN_FACTS_REFRESH_SEC`.

Middleware runs the same `classify()` locally without enrichment. The ingestion API re-classifies every event with enrichment, and that result is the one stored.

### 2. Edge Middleware (`@trafficpulse/middleware`)
Provides drop-in integration for Next.js, Express, and Cloudflare Workers:
- Runs classifier locally at the edge with zero round-trip overhead.
- Dispatches telemetry asynchronously via fire-and-forget requests.
- Implements bounded retries (max 2) and exponential backoff.
- Strictly fail-open: backend failure never impacts the host application.

### 3. Client Sensor (`@trafficpulse/tracker`)
Zero-dependency (<3KB) telemetry collector:
- Collects screen dimensions, webdriver presence, and interaction counters.
- Behavioral signals (mouse entropy, scroll entropy, pointer path shape, click check, WebGL renderer) are opt-in by default. Environment checks are booleans and on by default (DEC-021).
- Honors browser privacy signals (Do Not Track, Global Privacy Control).

### 4. Ingestion & Storage Pipeline (`apps/dashboard`)
Production ingestion API (`POST /api/v1/events`):
- Enforces 64KB maximum payload bounds and strict schema validation.
- Sanitizes and strips untrusted client-supplied classification claims.
- Looks up network type, reverse DNS and referral source, then classifies with the current known facts.
- Hashed API key authentication with SHA-256.
- Idempotency deduplication preventing replayed telemetry from inflating statistics.
- Automated data retention pruning (default 90 days).
- Verifies Web Bot Auth signatures on visitor headers forwarded by server-side integrations (`WebBotAuthVerifier` from `@trafficpulse/classifier/server`). Key directories are fetched only for Signature-Agent origins in the known facts, without redirects, with a timeout and a size limit, and cached. The outcome reaches `classify()` as `enrichment.signature`; a verified signature is a fast-path decision (DEC-015).
- Groups each stored event into a session (hash of site, masked IP and User-Agent; 30-minute gap) and recomputes the session label with `classifySession` from the classifier. Label changes are kept as revisions on the session; the event's own label is never changed (DEC-014).
- Adds unsure non-browser User-Agents, datacenter networks and low-confidence sessions to the review queue (`ReviewItem`), with a volume threshold and per-site caps. An approved User-Agent or network becomes a known fact (DEC-016).


### 5. Agent Test Harness (`packages/harness`, private)
Produces labeled traffic for the vendor x mode x platform matrix. Not published and not part of the runtime:
- Expands vendor profiles into matrix cells and runs them against a test site that has the real middleware and browser sensor installed.
- Takes each visit's label from the page URL, so real agents can be recorded by giving them a cell's URL.
- Writes one JSONL record per visit with the label, the payload each tier sent, and the classifier's answer per tier. See [HARNESS.md](HARNESS.md).
