# Changelog

All notable changes to this project will be documented in this file.
See [Conventional Commits](https://www.conventionalcommits.org/) for commit guidelines.

## 0.1.0 (not yet released)

First public version. Versions start at 0.1.0 rather than 1.0.0 because the classifier has not been measured on real labeled traffic yet. Until 1.0.0, a minor version can contain breaking changes.

### Phase 2

- **agent test harness**: New private package `packages/harness`. It expands a vendor x mode x platform matrix (102 cells, 13 vendors, 5 platforms, plus search-crawler, human and script controls) and runs it against a test site that has the real middleware and browser sensor installed. Drivers: simulated HTTP (default), Playwright, and `serve` for real agents, where the cell label is taken from the page URL. Each event is stored as a JSONL record with its true label, the payload each tier sent, and the classifier's answer per tier. See docs/HARNESS.md.
- **client environment and in-app browsers**: Classifier 3.1.0-evidence. Every result has a `clientEnvironment` (OS, browser, mobile, in-app status, app name, client hints and mismatches), kept apart from the actor label. In-app browsers are detected from the Android `; wv)` token, the `X-Requested-With` app package, app User-Agent tokens (FBAN/FBAV, Instagram, LinkedIn, TikTok and others) and the iOS WebView User-Agent shape. New known-fact kind `in_app` adds apps at runtime. The iOS WebView now counts as a browser, so those visits are labeled human instead of unknown. New evidence: mobile hint mismatch, engine version mismatch, `HeadlessChrome` brand in `sec-ch-ua` (reason code `HEADLESS_CLIENT_HINT`) and in-app browser (`IN_APP_BROWSER`). The Android and Linux platform pair no longer counts as a mismatch in either direction (Android desktop-site mode).
- **referral from the app package**: When an Android in-app browser sends no referrer and no `utm_source`, the app package in `X-Requested-With` is matched against the known AI apps. `X-Requested-With` is now one of the visitor headers the middleware forwards.
- **dashboard**: Events store `clientOs`, `clientBrowser`, `clientMobile`, `inAppBrowser` and `inAppName` (new nullable columns; run `db:push`). The overview returns `aiReferralsByPlatform` and `aiReferralsByApp`, and the "Humans from AI answers" panel shows both. The ingestion response includes `clientOs`, `inAppBrowser` and `inAppName`.
- **harness**: Predictions include the client environment, and the report has a client-environment table by how the link opened.
- **vendor coverage as data**: Classifier 3.2.0-evidence. New vendor registry (`packages/classifier/src/facts/vendors.ts`, exported as `AI_VENDORS`) with 19 vendors, including Chinese and European labs that publish no IP ranges. Each lists all five modes as an agent, an app or a gap with the reason, with identification, verification method and basis. The AI referrers, `utm_source` values and app packages in the bundled known facts are now derived from it, which adds Doubao, Gemini's `android-app://` referrer, Grok and DeepSeek packages, Kimi, ERNIE Bot, ChatGLM, Duck.ai and others. docs/VENDORS.md is generated from it (`node scripts/vendor-coverage.mjs`) and a test keeps it current.
- **fifth mode, search index**: AI search indexers (OAI-SearchBot, Claude-SearchBot, PerplexityBot, new Meta-WebIndexer rule) are their own mode, `search_index` (DEC-013). Their actor label is unchanged (`ai_agent`). The harness has `search_index` cells.
- **vendor and mode on results**: Classification results for declared agents carry `vendorId` and `agentMode`. Events store them (new nullable columns; run `db:push`), the ingestion response returns them, and the dashboard shows declared AI agents by mode. New actor families: xAI, DeepSeek, Alibaba, Moonshot, Baidu, Zhipu.
- **session-level classification**: New pure function `classifySession` in the classifier (`session.ts`). It judges a group of events from the per-request scores plus session evidence: robots.txt fetch, metronomic timing, fast page rate, no JS on a site with the sensor, interaction across pages, JS without interaction, and wide crawl. A verified request decides the session. Session confidence is capped at 0.85 (DEC-014).
- **sessions in the dashboard**: New `Session` table and `Event.sessionId` (run `db:push`). Each ingested event is attached to a session keyed by a hash of site, masked IP and User-Agent with a 30-minute gap, and the session label is recomputed with a revision history (last 20). Request labels are not changed. The ingestion response returns `sessionId`, `sessionActorType` and `sessionRevised`. The overview returns `sessions` (total, label mix, relabeled count, recent revisions) and the dashboard shows them. Sessions are pruned with events.
- **signed agent requests (Web Bot Auth)**: Classifier 3.3.0-evidence. New pure module `web-bot-auth.ts` parses `Signature-Input`, `Signature` and `Signature-Agent` (plain string and dictionary forms), picks the signature tagged `web-bot-auth`, checks its time window and builds the RFC 9421 signature base. New `WebBotAuthVerifier` in `@trafficpulse/classifier/server` fetches the agent's key directory, matches the keyid by JWK thumbprint and checks the Ed25519 signature. Directories are fetched only for known Signature-Agent origins: the vendor registry adds `signatureAgent` (ChatGPT agent `https://chatgpt.com`, and Google-Agent `https://agent.bot.goog`, which replaces the Project Mariner entry), and the new known-fact kind `signature_agent` adds more. A verified signature labels the request as that agent with status `verified` on the fast path (reason code `SIGNED_AGENT_VERIFIED`). Failed signatures (`invalid`, `expired`, `unknown_key`) and signatures from unlisted agents count against a human label; a directory outage counts for nothing (DEC-015).
- **decision-model runner**: `packages/harness/pilot/run_model.py` scores harness rows with a decision model and records the hardware it ran on (NVIDIA, Apple silicon or CPU). `--gemini` uses the Google Gemini Decisions API; `--name` and `--base-url` use any server that speaks `POST /v1/systemone`. Pilot rows now carry the request state shown to a model (no id, path, address or referrer). `evaluate.py --predictions` adds a zero-shot section. Only synthetic harness rows are accepted (DEC-019). Zero-shot, Gemini scored 65.0% on the combined view against 66.5% for evidence scoring, and option order made no difference.
- **middleware forwards `Host`**: needed to rebuild the signed `@authority`.
- **review queue**: New `ReviewItem` table (run `db:push`). Non-browser User-Agents and datacenter networks that stay unknown or low-confidence are queued after `REVIEW_MIN_COUNT` requests (default 5), and sessions with 3 or more requests and an unsure label are queued at once. Per-site caps: `REVIEW_QUEUE_CAP` pending (200) and `REVIEW_CANDIDATE_CAP` collecting (1000). New admin endpoints `GET/POST /api/v1/admin/review` and `GET /api/v1/admin/review/export` (NDJSON labeled examples). Approving a User-Agent or network adds a known fact with source `review_queue`, so the next request is labeled on the fast path. The overview returns `review` counts and the dashboard has a review panel (DEC-016).
- **dashboard**: events store `signatureAgent` and `signatureStatus` (new nullable columns; run `db:push`), the ingestion response returns both, and the overview returns `signedRequests` (verified, failed, unlisted, by agent), shown under declared AI agents. New settings `WEB_BOT_AUTH_ENABLED` and `WEB_BOT_AUTH_TIMEOUT_MS`. Signatures are only checked on events from server-side integrations, never on the browser sensor's own request.
- **decision-model pilot**: New `harness pilot-export` command writes a feature table from harness records (one row per view: middleware, sensor, both), built with the classifier's own evidence code. New `packages/harness/pilot/evaluate.py` trains gradient-boosted trees and logistic regression with whole vendors held out and compares them with evidence scoring on accuracy, macro-F1, calibration error and latency. It is a report only (DEC-017): no default model, no change to classification. Results and the list of models not run are in docs/DECISION_MODELS.md.
- **harness shortcut controls**: 37 new matrix cells (143 in total) remove label shortcuts the pilot found (DEC-018): agents that arrive from a search result, social post or AI answer, agents that move the pointer by script, cloud agents on Windows and macOS, and people with behavior signals off. The sensor profile has a `behavior` switch that omits the renderer, mouse and scroll fields as the tracker does by default. The pilot reruns on this matrix.
- **browser-sensor checks**: Classifier 3.4.0-evidence and sensor (`packages/tracker` and `apps/dashboard/public/trafficpulse.js`). On by default, sent as booleans: `navigatorConsistency`, `languagesPresent`, `windowConsistency`; plus `jsTimingMs`, recorded and not scored. With `data-enable-behavior`: `pointerStraightness`, `pointerSpeedCv`, `clickWithoutPointer`. New evidence `navigator_object_modified`, `navigator_languages_empty`, `inconsistent_window_metrics`, `desktop_chrome_without_plugins`, `pointer_path_scripted` and `click_without_pointer_path`. A pointer with an almost constant speed no longer counts as human interaction (DEC-021). Path straightness is recorded without weight, and touch input is ignored by the pointer checks. A declared bot User-Agent with entropy between 1.0 and 1.2 and a near-constant-speed pointer no longer becomes `unknown` through the conflicting-biometrics rule (3.4.1: any entropy). The ingestion API validates and stores the new fields. The harness has `HARNESS_WITHOUT_NEW_SENSOR_CHECKS=1` to score the same traffic without them, and the browser driver moves the pointer in straight steps for scripted cells.
- **real-agent run tooling**: `harness serve` writes the cell URLs, grouped into five real-agent runs, to a local HTML file (never served, so a crawler cannot create wrongly labeled visits), and checks Web Bot Auth signatures on the visitor's request with the same verifier the dashboard uses (the result is stored on the record and scored in the middleware and combined views, not the sensor view). New `harness inspect` prints each record's label, predictions, evidence, sensor fields and check flags. New runbook docs/REAL_AGENT_RUNS.md. The decision-model runner skips `real_agent` rows for every backend (DEC-022). No real-agent data has been recorded yet.
- **sensor check fixes after review**: Classifier 3.4.1-evidence. The sensor's click check runs in the capture phase, so a link click in a single-page app no longer sets `clickWithoutPointer` on the next page view, and `teardown()` now removes the capture listeners. A pushState navigation sends the page view being left if its beacon has not gone out. The plugin check is skipped when the client hints say Android (Chrome desktop mode on Android sends a Linux UA and has no plugins). The conflicting-biometrics rule no longer fires on a scripted pointer, whatever its entropy. The dashboard session layer no longer counts a page with a scripted pointer as interaction. The pilot's before view keeps the sent plugins value (the first before-run set it to present for every row); corrected tree numbers are in docs/HARNESS.md. The pilot report states which provenance values its input holds.

### Classifier (Phase 1)

- **evidence scoring**: The fixed rule chain is replaced by two layers. Known facts and verified identities decide first (`decidedBy: fast_path`). Everything else is weighted evidence over five classes with a softmax; a label is given only when the top class is at least 0.60 and leads by 0.15, otherwise `unknown` (`decidedBy: evidence_scoring`). `CLASSIFIER_VERSION` is now `3.0.0-evidence`.
- **network type**: New `@trafficpulse/classifier/server` entry with an offline IP-to-ASN table (iptoasn.com) and datacenter, VPN and residential detection.
- **reverse DNS**: Forward-confirmed reverse DNS for Googlebot, Bingbot, Applebot, Amazonbot, DuckDuckBot, YandexBot and Baiduspider, with timeouts and caching.
- **referrals**: `referralType` and `referralSource` from `utm_source` and the visitor's referrer, with a "Humans from AI answers" dashboard panel and a traffic-mix panel.
- **known facts**: Referrers, `utm_source` values, hosting networks, reverse-DNS rules, vendor ranges and approved identifiers can be added through `/api/v1/admin/known-facts` and apply within 60 seconds, without a release.
- **signatures**: Added Claude-User, Claude-SearchBot, Perplexity-User, MistralAI-User, Meta-ExternalFetcher, Google-CloudVertexBot, AI2Bot, GoogleOther and PetalBot.
- **middleware**: Forwards more visitor headers (fetch metadata, client hints, `Signature*`, `From`, `Via`) and `utmSource`. Reports the real classifier version instead of a fixed `1.0.0`.

### Fixes (Phase 1)

- Vendor IP ranges were not found inside bundled servers (Next.js), so IP verification was silently off and crawlers from published ranges were only `claimed`. The ranges are now imported directly.
- The ingestion request's own `Referer` header is no longer stored as the visitor's referrer.

### Earlier hardening

### Security

- **ingestion**: An invalid API key is now rejected (`401 INVALID_API_KEY`) instead of falling back to a `siteId` lookup, and presenting any `X-Api-Key` no longer skips the origin check. The key's site must match the payload `siteId` (`403 SITE_MISMATCH`). Keyless requests need a matching `Origin`. New `REQUIRE_API_KEY` setting.
- **proxy trust**: The client IP is the `X-Forwarded-For` entry `TRUSTED_PROXY_HOPS` from the right (default 1), not the client-controlled leftmost entry. IP addresses are validated.
- **middleware (behavior change)**: The Express adapter no longer trusts `X-Forwarded-For` unless `trustForwardedFor: true`. All adapters forward the visitor IP and selected headers, which the dashboard honors only with a valid API key.
- **verified bots**: Vendor IP ranges replaced with the vendors' published lists (Google, OpenAI, Anthropic). Previously general Google infrastructure ranges counted as Googlebot and real crawler addresses were unverified. The loader fails safe instead of using stale built-in ranges. The refresh script now exits non-zero on failure and uses the correct Anthropic URL.
- **denial of service**: Asynchronous API key derivation with a format pre-check, request bodies limited while streaming, rate limiter memory bounded, and a per-site limiter applied after authentication.
- **admin auth**: Removed the unused cookie path. Placeholder secrets from `.env.example` are rejected in production.
- **dashboard**: `keyHash` is no longer returned by the analytics API; site domains are validated; Content-Security-Policy no longer allows `unsafe-eval` in production; the unused image optimizer is disabled.

### Fixes

- The browser tracker now sends `?siteId=` so the CORS preflight succeeds in production; disallowed origins no longer receive `Access-Control-Allow-Origin: null`.
- IPv6 masking now truncates compressed addresses to /64. Query strings and fragments are stripped from stored paths and referers.
- Prometheus histogram buckets were counted twice.
- `durationMs: 0` is stored as 0; concurrent requests with the same idempotency key return a duplicate instead of a 500.
- IPv4-mapped IPv6 addresses match IPv4 ranges. Tracker teardown no longer disturbs another tracker's `pushState` wrapper.

### Deployment

- `docker compose up` now creates the database tables (`db-init` job). `POSTGRES_PASSWORD` is required and the app binds to `127.0.0.1:3000`. The container health check uses the liveness endpoint.
- Kubernetes manifest creates the `trafficpulse` namespace; the NetworkPolicy example restricts ingress.
- CI uses least-privilege permissions and releases are gated on tests.

### Corrections to 0.1.0 notes

- API keys are derived with scrypt, not stored as plain SHA-256 hashes. The schema is applied with `prisma db push`; there are no committed migrations.

## 0.1.0 (2026-10-13)

### Features and Hardening

- **epistemic classifier**: Add heuristic confidence ceilings, precedence rules, and fallback to `unknown` when signals conflict.
- **data provenance**: Move hardcoded vendor CIDRs to versioned data file (`packages/classifier/data/ip-ranges.json`) with automated monthly refresh workflow.
- **privacy**: Make behavioral telemetry (mouse entropy, scroll entropy, WebGL renderer) opt-in by default via `enableBehavior`. Add Global Privacy Control (GPC) enforcement.
- **database lifecycle**: Add compound index `@@index([siteId, actorType])`, support PostgreSQL as production database, committed migration workflows, and data retention pruning jobs.
- **security**: Store API keys as SHA-256 hashes, guard admin analytics routes with `verifyAdminAuth`, scope CORS headers by registered site origin, add strict CSP and security headers, and eliminate PII from logs.
- **resilience**: Multi-runtime middleware adapters (Next.js, Express, Cloudflare Workers) strictly fail-open with bounded retries and 3,000 ms timeouts.
- **observability**: Structured JSON logging with request IDs and zero PII. Protected Prometheus exposition endpoint at `/api/metrics`.
- **deployment**: Pinned Dockerfile with Node 22 Alpine, unprivileged `nextjs` user, Next.js standalone build, separate DB-independent liveness health probe, and Kubernetes deployment manifests.

