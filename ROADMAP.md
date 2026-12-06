# TrafficPulse Roadmap

The current plan is the four-phase roadmap in the [README](README.md#roadmap). It covers the evidence-scoring classifier, session-level classification, the review queue, CDN connectors, the streaming pipeline and the System One decision model (Jev, Laya, the Google or OpenAI Decisions APIs, other System One models or gradient-boosted trees, chosen by measured results).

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
- [ ] Add multi-page visits to the harness so session judgment (DEC-014) is measured, then tune the session weights.
- [ ] Serialize session creation so concurrent first requests from one visitor cannot open two sessions (Phase 3 pipeline).
- [ ] Record real signed requests from ChatGPT agent and Google-Agent with `harness serve` and keep one as a test vector.
- [ ] Track Web Bot Auth nonces so a signature cannot be replayed within its window (DEC-015).
- [ ] Bundle a User-Agent rule for Google-Agent once its exact string is confirmed.
- [ ] Replace the fixed review thresholds with the decision model's probability once Layer 4 exists (DEC-016).
- [ ] Add TLS fingerprints to the review queue once a connector forwards them.
- [ ] Decision-model pilot, second part: run Jev, Laya, the five shortlisted open models and the Google Gemini Decisions API through `packages/harness/pilot` on a GPU machine with Hugging Face access and a key. Gemini gets harness traffic only, never customer traffic. Add an adapter that refuses review-queue input.
- [ ] Add undeclared crawler cells (unknown crawler User-Agents, residential and datacenter) to the harness. The pilot's open subset has no crawler examples, so crawler accuracy is untested.
- [ ] Close the human-interaction gap the scripted-agent control found: the classifier treats pointer entropy above 1.0 with more than 2 interactions as human, and a script can produce that.
- [ ] Record real-agent harness data and rerun the pilot per provenance. Until then the pilot only checks the pipeline.
- [ ] Measure model latency inside the dashboard server (ONNX Runtime for Node), not in Python.
- [ ] Calibrate on held-out data (nested folds or a separate calibration split) before any model probability replaces a confidence value.
- [x] Remove the harness shortcuts the pilot found: agent cells with AI, search and social referrers, scripted pointer movement, cloud agents off Linux and people without behavior signals (DEC-018). Confirm these assumed profiles with real agents.
- [ ] Use the review queue export (`trafficpulse.review.label/1`) as pilot input once approved items exist. Its labels are for identifiers and sessions, so they need a rule that maps them to events (for example the events of the approved session).

## Backlog (not yet assigned to a phase)

- [ ] Threat intelligence feed ingestion (AbuseIPDB, Project Honey Pot).
- [ ] Redis-backed rate limiting and deduplication for multi-instance deployments.
- [ ] SDKs for Python (FastAPI, Django) and Go (chi, gin).
- [ ] Multi-region deployment guide with read replicas.

Items from the earlier milestone list that are now part of the README phases: reverse-DNS verification (Phase 1), live dashboard updates (Phase 3), alerting, SSO / RBAC and warehouse exports (Phase 4).

## Open items

- [x] AI search indexers (OAI-SearchBot, Claude-SearchBot, PerplexityBot) are a fifth mode, `search_index` (DEC-013). Their actor label stays `ai_agent`.
- [x] Version set to 0.1.0 in every package (nothing had been published or tagged). The release workflow publishes on a `v*.*.*` tag, so the first release is tag `v0.1.0`. The two pending changesets were folded into CHANGELOG.md; new changes add changesets as before.
- [ ] Decision-model runner follow-ups: pin the model revisions and run the open models once Hugging Face Jobs billing is enabled (DEC-019); test the pplx and eshbartur shims on real weights; run each open model a second time with the options reversed (Gemini is order independent); evaluate Laya and Jev 27B (needs 80 GB); try Gemini with a different prompt, and with more than the request state once sessions are available.
- [ ] Phase 4: wire the default decision model into the dashboard by the DEC-019 rule (best-measured model that fits the detected hardware, trees on CPU, hosted API only with opt-in); fine-tune the best open model on real labeled traffic.
