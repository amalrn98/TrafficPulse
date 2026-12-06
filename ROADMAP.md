# TrafficPulse Roadmap

The current plan is the four-phase roadmap in the [README](README.md#roadmap). It covers the evidence-scoring classifier, session-level classification, the review queue, CDN connectors, the streaming pipeline and the System One decision model (the Google Gemini Decisions API or gradient-boosted trees, with an open interface for any other model, chosen by measured results).

This file records the foundation work already done and a backlog of items that are not yet assigned to a phase.

## Foundation work (completed)

These pieces exist today. They are the base the plan builds on. They do not make the project production ready for enterprise use, because the classifier is still a rule-based first version.

- [x] First-version classifier with a fixed taxonomy and heuristic confidence values.
- [x] Middleware for Next.js, Express and Cloudflare Workers.
- [x] Fail-open middleware with timeouts and bounded retries.
- [x] Privacy controls: opt-in behavioral signals, GPC and DNT support, IP masking.
- [x] Database lifecycle: compound indexes, retention pruning, PostgreSQL support.
- [x] Hardened Docker image (Node 22 LTS Alpine, non-root user, standalone output).
- [x] Structured JSON logging and Prometheus metrics endpoint (`/api/metrics`).

## Coverage matrix (vendor x mode x platform)

Getting AI traffic right depends on covering every way each vendor reaches a site. See [How AI traffic reaches a site](README.md#how-ai-traffic-reaches-a-site). The work items are in README Phase 2. In short:

- [x] For each vendor, list its modes (training crawl, search index, user fetch, browser agent, link click from the app) with User-Agent, IP ranges, reverse DNS, signing and referrer per mode. See [docs/VENDORS.md](docs/VENDORS.md), generated from `packages/classifier/src/facts/vendors.ts`.
- [x] Bundle the OAI-SearchBot, ChatGPT-User, PerplexityBot and Perplexity-User range lists so those agents can be verified, not only claimed (DEC-028).
- [ ] For the two modes that run a browser, test each client platform (Android, iOS, Windows, macOS, Linux) and record the headers, in-app browser markers and referrer each one sends.
- [x] Record which integration tier sees each cell. Non-JS modes are visible only to middleware and CDN connectors. The harness records each tier's payload per event ([docs/HARNESS.md](docs/HARNESS.md)).
- [x] Feed every cell into the test harness so the decision model is trained and measured on the whole matrix, not only on declared crawlers. Cells come from `packages/harness/src/vendors.ts`; modes without a profile are listed as gaps.
- [ ] Confirm the `assumed` profiles with real agents (`harness serve`) and mark them `observed`.
- [x] Add multi-page visits to the harness so session judgment (DEC-014) is measured (`harness sessions`, DEC-023). Tuning the weights is a separate step and waits for the two decisions below.
- [x] `js_without_interaction` no longer fires when behavior signals are off (DEC-024, classifier 3.4.2).
- [x] Sensor interaction when behavior is off: decided to leave it as is (owner, 6 December 2026). The `keydown` counter runs outside the behavior gate in both sensors, so `interactionCount` is a real key-press count there and is 0 only for a visitor who never types; the harness simulates it as 0 for everyone. Dropping the field would remove the `keyboard_or_touch_interaction` evidence. The session rule already treats interaction as unmeasured without entropy fields.
- [x] A fast-path label under 0.60 is kept at session level when nothing contradicts it (DEC-025, classifier 3.4.3).
- [x] Session crawl evidence supports `ai_agent` for declared search indexers (DEC-026, classifier 3.4.4).
- [ ] Re-measure sessions with real-agent visits (several pages per agent) and replace the assumed page count, pace and robots.txt patterns. Add repeat page visits and revisits to the patterns.
- [ ] Add a session view to `harness pilot-export` once session patterns are measured on real agents.
- [x] Serialize session creation so concurrent first requests from one visitor cannot open two sessions (DEC-034). The PostgreSQL advisory-lock path still needs a test on a live multi-instance setup.
- [ ] Record real signed requests from ChatGPT agent and Google-Agent with `harness serve` and keep one as a test vector.
- [x] Track Web Bot Auth nonces so a signature cannot be replayed within its window (DEC-015, DEC-029). In memory and per instance.
- [x] Share the Web Bot Auth nonce table between server instances through Redis (DEC-035).
- [x] Bundle a User-Agent rule for Google-Agent (DEC-031).
- [ ] Make the harness Google `browser_agent` profile send the documented Google-Agent User-Agent (it sends a plain Chrome string today, so the classifier rule is not exercised by the matrix).
- [ ] Bundle Google's `user-triggered-agents.json` ranges so an unsigned Google-Agent request from the agent's own addresses can be `verified`. The host is blocked in the build sandbox; fetch it from a machine that can reach it.
- [ ] Replace the fixed review thresholds with the decision model's probability once Layer 4 exists (DEC-016).
- [x] Add TLS fingerprints to the review queue once a connector forwards them (DEC-033).
- [ ] Test the edge connectors on live Cloudflare (Enterprise Bot Management), Fastly and Akamai accounts: confirm field names and plan limits, record JA4 values of common browsers and agent frameworks, and measure whether a fingerprint adds accuracy before giving it a scoring weight.
- [ ] Read an HTTP/2 fingerprint on Cloudflare and Fastly (no field was confirmed; only Akamai's text format is supported).
- [ ] A JA4 shared by one agent framework and ordinary software cannot be told apart; decide whether approval needs a minimum of distinct networks.
- [x] Undeclared crawler cells (datacenter and residential) added (DEC-027). Their true label, `automation_tool`, is a choice; `unknown` is a fair answer.
- [ ] Finish closing the human-interaction gap the scripted-agent control found. Scripts with a straight path or constant speed are now scored as scripted (DEC-021); a script that varies both like a person still passes. Measure this with real agents and, if needed, add more pointer measures (acceleration, pauses, click position).
- [ ] Record real-agent harness data and rerun the pilot per provenance. Partly done: Run 1 (6 December 2026, 39 visits on a temporary Render service, DEC-030) is recorded and summarized in docs/REAL_AGENT_RUNS.md. It has no confirmed vendor-agent visit, so the pilot still only checks the pipeline. Still needed: ChatGPT agent, Gemini, Comet and Copilot runs with the agent confirmed, and a person on a home PC.
- [ ] The browser sensor measures pointer and click behaviour only in the first 2 seconds, so a person who starts moving later counts as having no interaction. Fix needs a second, later beacon that updates the stored event (server support required).
- [ ] Add a known Tor exit list as network evidence. A likely Tor Browser visit in Run 1 was `human_browser`.
- [ ] Check whether AS200651 and similar small providers belong on the hosting list (a Run 1 visit from it was treated as not hosting; unverified).
- [ ] Remote-desktop services (BrowserStack, Browserling) put a person on a datacenter network; without pointer movement they stay `unknown`. Decide whether that is the wanted answer or whether known remote-desktop networks get their own evidence.
- [ ] No agent in Run 1 sent Web Bot Auth headers. Signature verification remains untested on real traffic (see the signed-request item above).
- [x] Add a stealth-patched browser option to the harness browser driver (DEC-032), marked `driven_browser`, to measure the environment checks on a patched headless browser. It cannot go through `serve`, which marks everything `real_agent`.
- [x] Vendor-`none` Linux cloud agent cell added (DEC-027).
- [ ] Revisit DEC-022 (real-agent rows stay local) before the Phase 4 run of a hosted model on real labeled traffic.
- [ ] Measure model latency inside the dashboard server (ONNX Runtime for Node), not in Python.
- [ ] Calibrate on held-out data (nested folds or a separate calibration split) before any model probability replaces a confidence value.
- [x] Remove the harness shortcuts the pilot found: agent cells with AI, search and social referrers, scripted pointer movement, cloud agents off Linux and people without behavior signals (DEC-018). Confirm these assumed profiles with real agents.
- [ ] Use the review queue export (`trafficpulse.review.label/1`) as pilot input once approved items exist. Its labels are for identifiers and sessions, so they need a rule that maps them to events (for example the events of the approved session).
- [ ] On a phone the sensor beacon fires about 2 seconds after load, before a person can scroll or touch, so phone visits show no scroll or pointer behavior (four Android visits on the Render test site, 6 December 2026). Decide whether the beacon should wait for interaction, or whether phone rows must be read as behavior-off (DEC-021 owner decision).
- [ ] Decide whether the sensor should read more than the three environment checks, now that a covered patch set turns 21 of 35 driven agent browsers into `human_browser` (DEC-032). Candidates: the client-hint brand mismatch is already used by the header layer; sensor-side checks for `toString` tampering, `Navigator.prototype` getter identity and iframe `contentWindow` consistency. Do not change the sensor without the owner's decision (DEC-021).
- [ ] Measure the environment checks on older headless builds and on real stealth kits, with `harness serve`. Plain headless Chromium passes all three, so the checks are tested only by unit tests so far (DEC-021).
- [ ] Replace the assumed pointer-shape values for simulated people and scripted agents with measurements from real traffic. Add a real recorded or hand-driven human session to the harness.
- [ ] Decide whether `jsTimingMs` carries weight once real-agent data exists. It is recorded only and sent by default (DEC-021). Path straightness is also recorded only.
- [ ] Driven browser agents are called `automation_tool` rather than `ai_agent` (0% on the driven set). Decide how the two non-human classes differ before changing weights.
- [ ] Measure false positives of the sensor checks: privacy and User-Agent switcher extensions that patch `navigator`, desktop Chrome with the PDF viewer off (empty plugins?), Android WebView and iOS WKWebView (outer window size 0?), Safari and Firefox (only Chromium was driven), mouse users who click without moving after load, and assistive tools.
- [ ] Add a `data-enable-environment="false"` switch if a site wants no environment checks at all (not requested; DEC-021 sets them on by default).

## Backlog (not yet assigned to a phase)

- [ ] Threat intelligence feed ingestion (AbuseIPDB, Project Honey Pot).
- [x] Redis-backed rate limiting (existing) and deduplication through idempotency keys, for multi-instance deployments.
- [ ] Load-test the ingest queue and worker, and test the ClickHouse sink against a real ClickHouse (DEC-036, DEC-037).
- [ ] Move dashboard reads to ClickHouse when the event volume needs it,.
- [ ] Backfill `integrationTier` for events stored before DEC-038 where it can be inferred (for example events with a JA4 are Tier 3), or let them age out with retention.
- [ ] Test the live-update stream behind common reverse proxies (nginx, Cloudflare, AWS ALB) and move notices to Redis pub/sub if the per-stream check becomes a measurable database load.
- [ ] Queue mode privacy: decide with the owner whether raw IPs in Redis are acceptable, or hash or truncate the address before queueing and give up the network checks that need it (DEC-036).
- [ ] SDKs for Python (FastAPI, Django) and Go (chi, gin).
- [ ] Multi-region deployment guide with read replicas.
- [ ] No-beacon check (run 2): on a site with the sensor, a page view from a datacenter network with a browser User-Agent and no sensor beacon after a delay is evidence of a fetcher. Needs a delayed re-judgment of the session and a measurement of how many real people block the script (DEC-045).
- [ ] Narrow decision-model rule (run 2): ask the hosted model only about middleware events on residential networks, where it caught 6 of 6 fetches that evidence scoring called human. Needs real human traffic to measure false alarms first (DEC-045, DEC-039).
- [ ] Firefox automation checks in the sensor; the current checks target Chromium (run 2, DEC-045).
- [ ] Rotating residential proxies: evidence for one visitor seen from many networks in a short time (run 2).

Items from the earlier milestone list that are now part of the README phases: reverse-DNS verification (Phase 1), live dashboard updates (Phase 3), alerting, SSO / RBAC and warehouse exports (Phase 4).

## Open items

- [x] AI search indexers (OAI-SearchBot, Claude-SearchBot, PerplexityBot) are a fifth mode, `search_index` (DEC-013). Their actor label stays `ai_agent`.
- [x] Version set to 0.1.0 in every package (nothing had been published or tagged). The release workflow publishes on a `v*.*.*` tag, so the first release is tag `v0.1.0`. The two pending changesets were folded into CHANGELOG.md; new changes add changesets as before.
- [ ] Decision-model runner follow-ups: try Gemini with a different prompt, and with more than the request state once sessions are available; re-run on real-agent harness records.
- [x] Phase 4: wire the decision model into the dashboard behind one interface (trees on CPU, a hosted API only with opt-in, any model through `/v1/systemone`). Off by default, shadow mode first (DEC-039).
- [ ] Alert follow-ups: resolve the webhook host and refuse private addresses at send time (DNS pinning); an alert page in the dashboard; alert history; email delivery if owners ask for it; rules on the decision model's disagreement rate and on ingestion errors; test against Slack and PagerDuty.
- [ ] Export follow-ups: re-export of late events (a per-hour row count to detect them); test against S3, R2 and GCS; run the BigQuery and Snowflake load examples; Parquet output; a download button in the dashboard; delete a site's files in the bucket when its data is deleted; stream very large hours to a multipart upload instead of building the file in memory.
- [ ] Access follow-ups: per-site rules for SSO users; a token and audit-log page in the dashboard; retention for the audit log; test against a real identity provider (Cloudflare Access, oauth2-proxy with Google or Okta); an option to turn off `ADMIN_API_KEY` once SSO works.
- [ ] Accuracy follow-ups: score confirmed real-agent runs per tier and add them to docs/ACCURACY.md; measure Tier 3 once the harness sends edge fields and fingerprints are approved; add driven-browser and stealth runs to the published page; consider showing the measured accuracy for a site's active tiers on the dashboard, labeled by its source.
- [ ] Calibration follow-ups: re-measure calibration on real labeled traffic before turning on `DECISION_MODEL_CONFIDENCE=model` (owner decision); calibrate evidence scoring's own scores the same way, since it decides most labels; show `confidenceType` on the dashboard; measure the calibration of remote backends.
- [ ] Decision model follow-ups: choose a default once real labeled traffic exists (owner decision); compare shadow answers with reviewed labels on the dashboard; copy the model fields to ClickHouse; fine-tune on real labeled traffic; batch requests to a remote backend; decide whether the 0.9 confidence cap stays once calibration is measured.
- [x] Bundle the OAI-SearchBot and ChatGPT-User ranges so the claim cells can be told from the real agents (DEC-028). The claim cells are still labeled `ai_agent` by the request; only verification status tells them apart.
- [ ] Decide whether a claim from an address in another list of the same family (a ChatGPT-User User-Agent from a GPTBot range) should stay `verified` or become `unverified` (DEC-028 keeps the family-wide match). The same question applies to a Google-Agent User-Agent from a Googlebot address, which is `verified` today (DEC-031).
- [ ] Re-fetch the Google and Bing lists with the refresh script from an environment that can reach those hosts (blocked in the build sandbox), and bundle Google's other published lists.
