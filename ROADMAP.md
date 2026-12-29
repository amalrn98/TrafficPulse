# TrafficPulse Roadmap

Active development stopped on 7 December 2026. [docs/PROJECT_SUMMARY.md](docs/PROJECT_SUMMARY.md) describes the state at close and the order to resume in. The four phases (evidence-scoring classifier, sessions and the review queue, edge signals and scale, decision models and enterprise features) are complete and listed under Completed phases. What is left is in the Backlog and Open items below.

This file records the foundation work already done and a backlog of items that are not yet assigned to a phase.

## Foundation work (completed)

These pieces exist today. They are the base the plan builds on. They do not make the project production ready for enterprise use, because the classifier is still a rule-based first version.

- [x] First-version classifier with a fixed taxonomy and heuristic confidence values.
- [x] Middleware for Next.js, Express and Cloudflare Workers.
- [x] Fail-open middleware with timeouts and bounded retries.
- [x] Privacy controls: opt-in behavioural signals, GPC and DNT support, IP masking.
- [x] Database lifecycle: compound indexes, retention pruning, PostgreSQL support.
- [x] Hardened Docker image (Node 22 LTS Alpine, non-root user, standalone output).
- [x] Structured JSON logging and Prometheus metrics endpoint (`/api/metrics`).

## Coverage matrix (vendor x mode x platform)

Getting AI traffic right depends on covering every way each vendor reaches a site. See [docs/VENDORS.md](docs/VENDORS.md) and [What it reports](README.md#what-it-reports). The completed items sit under Phase 2 below. In short:

- [x] For each vendor, list its modes (training crawl, search index, user fetch, browser agent, link click from the app) with User-Agent, IP ranges, reverse DNS, signing and referrer per mode. See [docs/VENDORS.md](docs/VENDORS.md), generated from `packages/classifier/src/facts/vendors.ts`.
- [x] Bundle the OAI-SearchBot, ChatGPT-User, PerplexityBot and Perplexity-User range lists so those agents can be verified, not only claimed (DEC-028).
- [ ] For the two modes that run a browser, test each client platform (Android, iOS, Windows, macOS, Linux) and record the headers, in-app browser markers and referrer each one sends.
- [x] Record which integration tier sees each cell. Non-JS modes are visible only to middleware and CDN connectors. The harness records each tier's payload per event ([docs/HARNESS.md](docs/HARNESS.md)).
- [x] Feed every cell into the test harness so the decision model is trained and measured on the whole matrix, not only on declared crawlers. Cells come from `packages/harness/src/vendors.ts`. Modes without a profile are listed as gaps.
- [ ] Confirm the `assumed` profiles with real agents (`harness serve`) and mark them `observed`.
- [x] Add multi-page visits to the harness so session judgment (DEC-014) is measured (`harness sessions`, DEC-023). Tuning the weights is a separate step and waits for the two decisions below.
- [x] `js_without_interaction` no longer fires when behaviour signals are off (DEC-024, classifier 3.4.2).
- [x] Sensor interaction when behaviour is off: decided to leave it as is (owner, 6 December 2026). The `keydown` counter runs outside the behaviour gate in both sensors, so `interactionCount` is a real key-press count there and is 0 only for a visitor who never types. The harness simulates it as 0 for everyone. Dropping the field would remove the `keyboard_or_touch_interaction` evidence. The session rule already treats interaction as unmeasured without entropy fields.
- [x] A fast-path label under 0.60 is kept at session level when nothing contradicts it (DEC-025, classifier 3.4.3).
- [x] Session crawl evidence supports `ai_agent` for declared search indexers (DEC-026, classifier 3.4.4).
- [ ] Re-measure sessions with real-agent visits (several pages per agent) and replace the assumed page count, pace and robots.txt patterns. Add repeat page visits and revisits to the patterns.
- [ ] Add a session view to `harness pilot-export` once session patterns are measured on real agents.
- [x] Serialise session creation so concurrent first requests from one visitor cannot open two sessions (DEC-034). The PostgreSQL advisory-lock path still needs a test on a live multi-instance setup.
- [ ] Record real signed requests from ChatGPT agent and Google-Agent with `harness serve` and keep one as a test vector.
- [x] Track Web Bot Auth nonces so a signature cannot be replayed within its window (DEC-015, DEC-029). In memory and per instance.
- [x] Share the Web Bot Auth nonce table between server instances through Redis (DEC-035).
- [x] Bundle a User-Agent rule for Google-Agent (DEC-031).
- [ ] Make the harness Google `browser_agent` profile send the documented Google-Agent User-Agent (it sends a plain Chrome string today, so the classifier rule is not exercised by the matrix).
- [ ] Bundle Google's `user-triggered-agents.json` ranges so an unsigned Google-Agent request from the agent's own addresses can be `verified`. The host is blocked in the build sandbox. Fetch it from a machine that can reach it.
- [ ] Replace the fixed review thresholds with the decision model's probability once Layer 4 exists (DEC-016).
- [x] Add TLS fingerprints to the review queue once a connector forwards them (DEC-033).
- [ ] Test the edge connectors on live Cloudflare (Enterprise Bot Management), Fastly and Akamai accounts: confirm field names and plan limits, record JA4 values of common browsers and agent frameworks, and measure whether a fingerprint adds accuracy before giving it a scoring weight.
- [ ] Read an HTTP/2 fingerprint on Cloudflare and Fastly (no field was confirmed. Only Akamai's text format is supported).
- [ ] A JA4 shared by one agent framework and ordinary software cannot be told apart. Decide whether approval needs a minimum of distinct networks.
- [x] Undeclared crawler cells (data centre and residential) added (DEC-027). Their true label, `automation_tool`, is a choice; `unknown` is a fair answer.
- [ ] Finish closing the human-interaction gap the scripted-agent control found. Scripts with a straight path or constant speed are now scored as scripted (DEC-021). A script that varies both like a person still passes. Measure this with real agents and, if needed, add more pointer measures (acceleration, pauses, click position).
- [ ] Record real-agent harness data and rerun the pilot per provenance. Partly done: Run 1 (6 December 2026, 39 visits on a temporary Render service, DEC-030) is recorded and summarised in docs/REAL_AGENT_RUNS.md. It has no confirmed vendor-agent visit, so the pilot still only checks the pipeline. Still needed: ChatGPT agent, Gemini, Comet and Copilot runs with the agent confirmed, and a person on a home PC.
- [ ] The browser sensor measures pointer and click behaviour only in the first 2 seconds, so a person who starts moving later counts as having no interaction. Fix needs a second, later beacon that updates the stored event (server support required).
- [ ] Add a known Tor exit list as network evidence. A likely Tor Browser visit in Run 1 was `human_browser`.
- [ ] Check whether AS200651 and similar small providers belong on the hosting list (a Run 1 visit from it was treated as not hosting. Unverified).
- [ ] Remote-desktop services (BrowserStack, Browserling) put a person on a data centre network. Without pointer movement they stay `unknown`. Decide whether that is the wanted answer or whether known remote-desktop networks get their own evidence.
- [ ] No agent in Run 1 sent Web Bot Auth headers. Signature verification remains untested on real traffic (see the signed-request item above).
- [x] Add a stealth-patched browser option to the harness browser driver (DEC-032), marked `driven_browser`, to measure the environment checks on a patched headless browser. It cannot go through `serve`, which marks everything `real_agent`.
- [x] Vendor-`none` Linux cloud agent cell added (DEC-027).
- [ ] Revisit DEC-022 (real-agent rows stay local) before the Phase 4 run of a hosted model on real labelled traffic.
- [ ] Measure model latency inside the dashboard server (ONNX Runtime for Node), not in Python.
- [ ] Calibrate on held-out data (nested folds or a separate calibration split) before any model probability replaces a confidence value.
- [x] Remove the harness shortcuts the pilot found: agent cells with AI, search and social referrers, scripted pointer movement, cloud agents off Linux and people without behaviour signals (DEC-018). Confirm these assumed profiles with real agents.
- [ ] Use the review queue export (`trafficpulse.review.label/1`) as pilot input once approved items exist. Its labels are for identifiers and sessions, so they need a rule that maps them to events (for example the events of the approved session).
- [ ] On a phone the sensor beacon fires about 2 seconds after load, before a person can scroll or touch, so phone visits show no scroll or pointer behaviour (four Android visits on the Render test site, 6 December 2026). Decide whether the beacon should wait for interaction, or whether phone rows must be read as behaviour-off (DEC-021 owner decision).
- [ ] Decide whether the sensor should read more than the three environment checks, now that a covered patch set turns 21 of 35 driven agent browsers into `human_browser` (DEC-032). Candidates: the client-hint brand mismatch is already used by the header layer. Sensor-side checks for `toString` tampering, `Navigator.prototype` getter identity and iframe `contentWindow` consistency. Do not change the sensor without the owner's decision (DEC-021).
- [ ] Measure the environment checks on older headless builds and on real stealth kits, with `harness serve`. Plain headless Chromium passes all three, so the checks are tested only by unit tests so far (DEC-021).
- [ ] Replace the assumed pointer-shape values for simulated people and scripted agents with measurements from real traffic. Add a real recorded or hand-driven human session to the harness.
- [ ] Decide whether `jsTimingMs` carries weight once real-agent data exists. It is recorded only and sent by default (DEC-021). Path straightness is also recorded only.
- [ ] Driven browser agents are called `automation_tool` rather than `ai_agent` (0% on the driven set). Decide how the two non-human classes differ before changing weights.
- [ ] Measure false positives of the sensor checks: privacy and User-Agent switcher extensions that patch `navigator`, desktop Chrome with the PDF viewer off (empty plugins?), Android WebView and iOS WKWebView (outer window size 0?), Safari and Firefox (only Chromium was driven), mouse users who click without moving after load, and assistive tools.
- [ ] Add a `data-enable-environment="false"` switch if a site wants no environment checks at all (not requested. DEC-021 sets them on by default).

## Completed phases

The phase plan the first version was built against. Every item is done. What is left of each is in the backlog and open items below.

### Phase 1: Evidence foundation (works with existing middleware)
- [x] Replace the fixed rule chain with an evidence-scoring classifier that combines signals instead of stopping at the first match.
- [x] ASN lookup and data centre versus residential IP detection.
- [x] Forward-confirmed reverse-DNS verification for crawlers that support it (Googlebot, Bingbot, Applebot, and others).
- [x] AI referrer and UTM tracking, with "humans from AI answers" as its own dashboard metric.
- [x] Forward more request headers from middleware for consistency checks.
- [x] Store known facts (signatures, IP ranges, verified identifiers) in a cache the classifier can update without a code release.

### Phase 2: Sessions and ground truth
All items below are built. What remains is measurement on real agents (runbook in [docs/REAL_AGENT_RUNS.md](docs/REAL_AGENT_RUNS.md)) and the follow-ups in the Backlog and Open items sections below.

- [x] Session-level classification with label revision over time.
- [x] Verification of signed agent requests (HTTP Message Signatures / Web Bot Auth).
- [x] Review queue in the dashboard for new identifiers and low-confidence sessions, feeding the known-facts cache and training data.
- [x] Agent test harness: run known agents against test sites to produce labelled traffic. Cover the full matrix of vendor x mode (training crawl, user fetch, browser agent, link click from the AI app) x client platform (Android, iOS, Windows, macOS, Linux), and record what each tier sees. See [docs/HARNESS.md](docs/HARNESS.md). Simulated and Playwright runs work today. Runs with real vendor agents use `harness serve` and are still to be done.
- [x] In-app browser detection: Android WebView (`; wv)` User-Agent token, `X-Requested-With` app package where sent), iOS in-app browsers (no reliable marker, so referrer and `utm_source`), and social app tokens (FBAN/FBAV, Instagram). Store the app as its own field.
- [x] Client environment fields: store OS, browser and in-app status separately from the actor label, use them for consistency checks (User-Agent platform versus client hints and other headers), and break down "humans from AI answers" by platform and app on the dashboard.
- [x] Vendor coverage as data: known-fact sets for every major AI vendor, including those that publish no IP ranges (several Chinese and European labs), with each vendor's modes listed separately. See [docs/VENDORS.md](docs/VENDORS.md): 19 vendors, with search index crawls as a fifth mode.
- [x] Early decision-model pilot, framework and gradient-boosted baseline: `harness pilot-export` writes a feature table from harness records, and `packages/harness/pilot/evaluate.py` trains gradient-boosted trees and logistic regression with whole vendors held out and compares them with the evidence-scoring classifier on accuracy, calibration and latency. See [docs/DECISION_MODELS.md](docs/DECISION_MODELS.md#pilot-results-phase-2). It is a report only. No default model is chosen and the classifier is unchanged.
- [x] Run the Google Gemini Decisions API through the pilot framework, zero-shot, on harness traffic only (free-tier requests may be used by Google, so no customer traffic). It scored 65.0% against 66.5% for evidence scoring. See [docs/DECISION_MODELS.md](docs/DECISION_MODELS.md). Re-run it on real-agent harness records once they exist.
- [x] Additional browser-sensor checks: three environment checks sent as booleans (navigator object unmodified, languages present, window metrics consistent) and a plugin check on desktop Chrome, all on by default. Also two scored pointer checks (speed variation, click with no pointer path) and a recorded path straightness, which need `data-enable-behavior`, plus a JS timing number that is recorded but not scored (DEC-021). On harness data they move simulated scripted-pointer agents from `human_browser` to `unknown` (25 events) and change nothing else. See [docs/HARNESS.md](docs/HARNESS.md#sensor-checks-phase-2-item-8).

### Phase 3: Edge signals and scale
- [x] CDN connectors (Cloudflare, Fastly, Akamai) for TLS and HTTP/2 fingerprints. Built and fixture-tested. Live-account testing is still to do ([docs/EDGE.md](docs/EDGE.md)). TLS fingerprints enter the review queue under the DEC-016 rule.
- [x] Streaming ingestion (queue) and an analytics database (ClickHouse or similar). Built and tested against a local Redis. Load testing, a real ClickHouse and moving dashboard reads to it are still to do. The queue is opt-in and its privacy cost is an owner decision (DEC-036). Serialised session creation, a shared Web Bot Auth nonce table and Redis rate limits cover multi-instance setups.
- [x] Live dashboard updates and integration-tier reporting per site (DEC-038). The tier is recorded on each event at ingestion. Events stored before this change show as "no tier recorded".

### Phase 4: Learning and enterprise readiness
- [x] Decision model (System One) behind one interface: in-process gradient-boosted trees, any `/v1/systemone` server, or the Gemini Decisions API (remote backends need an explicit opt-in). Off by default and shadow mode first, because neither model beat evidence scoring on the synthetic harness data. The default is chosen once real labelled traffic exists (DEC-039). Fine-tuning is still to do.
- [x] Calibrated probabilities: the exporter fits and measures a calibration with whole groups held out, and `DECISION_MODEL_CONFIDENCE=model` replaces heuristic confidence with it (`confidenceType: calibrated`). Off by default: on the synthetic harness data the calibrated tree model does little better than the majority class, so confidence stays heuristic until real labelled traffic shows otherwise (DEC-040).
- [x] Accuracy per integration tier: `harness accuracy` reports it per provenance and true class with cell-level confidence intervals, and [docs/ACCURACY.md](docs/ACCURACY.md) publishes it. The published numbers come from simulated harness traffic and are labelled as such. Figures for real traffic wait for confirmed real-agent runs (DEC-041). Tier 3 is not measured yet.
- [x] SSO / RBAC: viewer, analyst and admin roles. Site-scoped API tokens. SSO through an identity-aware proxy that forwards a signed JWT. An audit log of admin-API changes (DEC-042).
- [x] Data exports to warehouses: an NDJSON or CSV download and an hourly upload to S3-compatible storage that BigQuery, Snowflake and others load (DEC-043, [docs/EXPORTS.md](docs/EXPORTS.md)). Alerting: count, share and spike rules sent to webhooks or Slack, with counts only (DEC-044, [docs/ALERTS.md](docs/ALERTS.md)). Neither has been tested against a real provider yet.

## Backlog (not yet assigned to a phase)

- [ ] Threat intelligence feed ingestion (AbuseIPDB, Project Honey Pot).
- [x] Redis-backed rate limiting (existing) and deduplication through idempotency keys, for multi-instance deployments.
- [ ] Load-test the ingest queue and worker, and test the ClickHouse sink against a real ClickHouse (DEC-036, DEC-037).
- [ ] Move dashboard reads to ClickHouse when the event volume needs it.
- [ ] Backfill `integrationTier` for events stored before DEC-038 where it can be inferred (for example events with a JA4 are Tier 3), or let them age out with retention.
- [ ] Test the live-update stream behind common reverse proxies (nginx, Cloudflare, AWS ALB) and move notices to Redis pub/sub if the per-stream check becomes a measurable database load.
- [ ] Queue mode privacy: decide with the owner whether raw IPs in Redis are acceptable, or hash or truncate the address before queueing and give up the network checks that need it (DEC-036).
- [ ] SDKs for Python (FastAPI, Django) and Go (chi, gin).
- [ ] Multi-region deployment guide with read replicas.
- [x] No-beacon check (run 2): built for hosting networks as session evidence `no_beacon_hosted`, judged again 30 seconds after the page view (DEC-046). Still needed for home networks: a measurement of how many real people block the script.
- [ ] Narrow decision-model rule (run 2): `DECISION_MODEL_SCOPE=no_script_residential` limits the model to that traffic (DEC-046). Leaving shadow mode for it still needs real human traffic to measure false alarms.
- [ ] Firefox automation checks: the sensor now reports its engine, which catches a Chromium driver with a Firefox or Safari User-Agent (DEC-046). Checks for Firefox's own automation (Marionette, Playwright's Juggler) need a real Firefox sample first.
- [ ] Rotating residential proxies: evidence for one visitor seen from many networks in a short time (run 2). Not built: without the script, a shared User-Agent also links unrelated people, and a reliable link needs a per-visit identifier that sessions avoid on purpose (DEC-046).

Items from the earlier milestone list now live in Completed phases above: reverse-DNS verification (Phase 1), live dashboard updates (Phase 3), alerting, SSO / RBAC and warehouse exports (Phase 4).

## Open items

- [x] AI search indexers (OAI-SearchBot, Claude-SearchBot, PerplexityBot) are a fifth mode, `search_index` (DEC-013). Their actor label stays `ai_agent`.
- [x] Version set to 0.1.0 in every package (nothing had been published or tagged). The release workflow publishes on a `v*.*.*` tag, so the first release is tag `v0.1.0`. The two pending changesets were folded into CHANGELOG.md. New changes add changesets as before.
- [ ] Decision-model runner follow-ups: try Gemini with a different prompt, and with more than the request state once sessions are available. Re-run on real-agent harness records.
- [x] Phase 4: wire the decision model into the dashboard behind one interface (trees on CPU, a hosted API only with opt-in, any model through `/v1/systemone`). Off by default, shadow mode first (DEC-039).
- [ ] Alert follow-ups: resolve the webhook host and refuse private addresses at send time (DNS pinning). An alert page in the dashboard. Alert history. Email delivery if owners ask for it. Rules on the decision model's disagreement rate and on ingestion errors. Test against Slack and PagerDuty.
- [ ] Export follow-ups: re-export of late events (a per-hour row count to detect them). Test against S3, R2 and GCS. Run the BigQuery and Snowflake load examples. Parquet output. A download button in the dashboard. Delete a site's files in the bucket when its data is deleted. Stream very large hours to a multipart upload instead of building the file in memory.
- [ ] Access follow-ups: per-site rules for SSO users. A token and audit-log page in the dashboard. Retention for the audit log. Test against a real identity provider (Cloudflare Access, oauth2-proxy with Google or Okta). An option to turn off `ADMIN_API_KEY` once SSO works.
- [ ] Accuracy follow-ups: score confirmed real-agent runs per tier and add them to docs/ACCURACY.md. Measure Tier 3 once the harness sends edge fields and fingerprints are approved. Add driven-browser and stealth runs to the published page. Consider showing the measured accuracy for a site's active tiers on the dashboard, labelled by its source.
- [ ] Calibration follow-ups: re-measure calibration on real labelled traffic before turning on `DECISION_MODEL_CONFIDENCE=model` (owner decision). Calibrate evidence scoring's own scores the same way, since it decides most labels. Show `confidenceType` on the dashboard. Measure the calibration of remote backends.
- [ ] Decision model follow-ups: choose a default once real labelled traffic exists (owner decision). Compare shadow answers with reviewed labels on the dashboard. Copy the model fields to ClickHouse. Fine-tune on real labelled traffic. Batch requests to a remote backend. Decide whether the 0.9 confidence cap stays once calibration is measured.
- [x] Bundle the OAI-SearchBot and ChatGPT-User ranges so the claim cells can be told from the real agents (DEC-028). The claim cells are still labelled `ai_agent` by the request. Only verification status tells them apart.
- [ ] Decide whether a claim from an address in another list of the same family (a ChatGPT-User User-Agent from a GPTBot range) should stay `verified` or become `unverified` (DEC-028 keeps the family-wide match). The same question applies to a Google-Agent User-Agent from a Googlebot address, which is `verified` today (DEC-031).
- [ ] Re-fetch the Google and Bing lists with the refresh script from an environment that can reach those hosts (blocked in the build sandbox), and bundle Google's other published lists.
