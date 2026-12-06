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
- [ ] Bundle the OAI-SearchBot, ChatGPT-User and Perplexity-User range lists so those agents can be verified, not only claimed.
- [ ] For the two modes that run a browser, test each client platform (Android, iOS, Windows, macOS, Linux) and record the headers, in-app browser markers and referrer each one sends.
- [x] Record which integration tier sees each cell. Non-JS modes are visible only to middleware and CDN connectors. The harness records each tier's payload per event ([docs/HARNESS.md](docs/HARNESS.md)).
- [x] Feed every cell into the test harness so the decision model is trained and measured on the whole matrix, not only on declared crawlers. Cells come from `packages/harness/src/vendors.ts`; modes without a profile are listed as gaps.
- [ ] Confirm the `assumed` profiles with real agents (`harness serve`) and mark them `observed`.
- [x] Add multi-page visits to the harness so session judgment (DEC-014) is measured (`harness sessions`, DEC-023). Tuning the weights is a separate step and waits for the two decisions below.
- [ ] Decide how `js_without_interaction` should behave when behavior signals are off. The sensor then sends `interactionCount` 0 for everyone, so a person with JavaScript fires it and the session ends `unknown` (37 of 45 default-configuration human sessions in the simulated run). Options: skip the code when no site event carries behavior fields, or send a separate flag. Changes DEC-014 evidence, so it needs the owner's decision.
- [ ] Decide how session re-scoring should treat a fast-path label under 0.60 (for example an unverified claimed ChatGPT-User, 0.55). It is re-scored from label and confidence only and ends `unknown`, so a lone declared agent request loses its label at session level.
- [ ] Decide how session crawl evidence (`robots_txt`, `wide_crawl`) should treat search indexers, which are `ai_agent` (DEC-013). It currently ties `ai_crawler` and `search_crawler` against the indexer's own label and the session ends `unknown`.
- [ ] Re-measure sessions with real-agent visits (several pages per agent) and replace the assumed page count, pace and robots.txt patterns. Add repeat page visits and revisits to the patterns.
- [ ] Add a session view to `harness pilot-export` once session patterns are measured on real agents.
- [ ] Serialize session creation so concurrent first requests from one visitor cannot open two sessions (Phase 3 pipeline).
- [ ] Record real signed requests from ChatGPT agent and Google-Agent with `harness serve` and keep one as a test vector.
- [ ] Track Web Bot Auth nonces so a signature cannot be replayed within its window (DEC-015).
- [ ] Bundle a User-Agent rule for Google-Agent once its exact string is confirmed.
- [ ] Replace the fixed review thresholds with the decision model's probability once Layer 4 exists (DEC-016).
- [ ] Add TLS fingerprints to the review queue once a connector forwards them.
- [ ] Add undeclared crawler cells (unknown crawler User-Agents, residential and datacenter) to the harness. The pilot's open subset has no crawler examples, so crawler accuracy is untested.
- [ ] Finish closing the human-interaction gap the scripted-agent control found. Scripts with a straight path or constant speed are now scored as scripted (DEC-021); a script that varies both like a person still passes. Measure this with real agents and, if needed, add more pointer measures (acceleration, pauses, click position).
- [ ] Record real-agent harness data and rerun the pilot per provenance. Until then the pilot only checks the pipeline. The tooling and runbook exist (docs/REAL_AGENT_RUNS.md); the runs have to be made on a machine with a public URL.
- [ ] Add a stealth-patched browser option to the harness browser driver, marked `driven_browser`, to measure the environment checks on a patched headless browser. It cannot go through `serve`, which marks everything `real_agent`.
- [ ] Add a vendor-`none` Linux cloud agent cell to the matrix. Most hosted browser agents run Linux, so run 4 has no cell for them (changes the DEC-018 matrix, so it needs the owner's approval).
- [ ] Revisit DEC-022 (real-agent rows stay local) before the Phase 4 run of a hosted model on real labeled traffic.
- [ ] Measure model latency inside the dashboard server (ONNX Runtime for Node), not in Python.
- [ ] Calibrate on held-out data (nested folds or a separate calibration split) before any model probability replaces a confidence value.
- [x] Remove the harness shortcuts the pilot found: agent cells with AI, search and social referrers, scripted pointer movement, cloud agents off Linux and people without behavior signals (DEC-018). Confirm these assumed profiles with real agents.
- [ ] Use the review queue export (`trafficpulse.review.label/1`) as pilot input once approved items exist. Its labels are for identifiers and sessions, so they need a rule that maps them to events (for example the events of the approved session).
- [ ] Measure the environment checks on stealth-patched and older headless browsers with `harness serve`. Plain headless Chromium passes all three, so the checks are tested only by unit tests so far (DEC-021).
- [ ] Replace the assumed pointer-shape values for simulated people and scripted agents with measurements from real traffic. Add a real recorded or hand-driven human session to the harness.
- [ ] Decide whether `jsTimingMs` carries weight once real-agent data exists. It is recorded only and sent by default (DEC-021). Path straightness is also recorded only.
- [ ] Driven browser agents are called `automation_tool` rather than `ai_agent` (0% on the driven set). Decide how the two non-human classes differ before changing weights.
- [ ] Measure false positives of the sensor checks: privacy and User-Agent switcher extensions that patch `navigator`, desktop Chrome with the PDF viewer off (empty plugins?), Android WebView and iOS WKWebView (outer window size 0?), Safari and Firefox (only Chromium was driven), mouse users who click without moving after load, and assistive tools.
- [ ] Add a `data-enable-environment="false"` switch if a site wants no environment checks at all (not requested; DEC-021 sets them on by default).

## Backlog (not yet assigned to a phase)

- [ ] Threat intelligence feed ingestion (AbuseIPDB, Project Honey Pot).
- [ ] Redis-backed rate limiting and deduplication for multi-instance deployments.
- [ ] SDKs for Python (FastAPI, Django) and Go (chi, gin).
- [ ] Multi-region deployment guide with read replicas.

Items from the earlier milestone list that are now part of the README phases: reverse-DNS verification (Phase 1), live dashboard updates (Phase 3), alerting, SSO / RBAC and warehouse exports (Phase 4).

## Open items

- [x] AI search indexers (OAI-SearchBot, Claude-SearchBot, PerplexityBot) are a fifth mode, `search_index` (DEC-013). Their actor label stays `ai_agent`.
- [x] Version set to 0.1.0 in every package (nothing had been published or tagged). The release workflow publishes on a `v*.*.*` tag, so the first release is tag `v0.1.0`. The two pending changesets were folded into CHANGELOG.md; new changes add changesets as before.
- [ ] Decision-model runner follow-ups: try Gemini with a different prompt, and with more than the request state once sessions are available; re-run on real-agent harness records.
- [ ] Phase 4: wire the default decision model into the dashboard behind one interface (trees on CPU, a hosted API only with opt-in, any model through `/v1/systemone`); fine-tune on real labeled traffic.
