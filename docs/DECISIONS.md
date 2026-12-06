# Architecture and Implementation Decisions

This document records architectural decisions, trade-offs, and defaults adopted during repository hardening.

## Decision Log

### DEC-001: Dual Database Support Strategy (PostgreSQL and SQLite)
- **Context**: The project currently uses SQLite with `provider = "sqlite"` in Prisma. Production self-hosting requires PostgreSQL with concurrent write throughput, row-level locking, and connection pooling. Local development benefits from zero-configuration SQLite.
- **Decision**: Configure PostgreSQL as the authoritative production database with committed migrations (`prisma/migrations`). Retain SQLite support for local rapid testing and development. Implement a modular schema migration approach ensuring clean schema synchronization for both engines.
- **Status**: Accepted (Phase 2).

### DEC-002: Server-Authoritative API Key Authentication
- **Context**: Site registration currently generates plaintext API keys stored directly in the database.
- **Decision**: Hash API keys using SHA-256 before persistence (`keyHash`). Return the raw API key only once upon site creation or key rotation. Require an admin authentication secret (`ADMIN_API_KEY` or admin session) to access dashboard management routes.
- **Status**: Accepted (Phase 3).

### DEC-003: Strict Proxy Header Evaluation
- **Context**: Previous implementation trusted `X-Forwarded-For` by default whenever `NODE_ENV === 'production'`.
- **Decision**: Require explicit opt-in via `TRUST_PROXY=true` and optional `TRUSTED_PROXY_IPS` CIDR validation to prevent client-side IP spoofing attacks.
- **Status**: Accepted (Phase 3).

### DEC-004: Regression Suite Framing for Classifier Fixtures
- **Context**: Previous documentation presented 19 test fixtures as a 100% accuracy evaluation benchmark.
- **Decision**: Refactor fixture reporting to describe regression suites rather than empirical model accuracy. Expand fixtures with adversarial and held-out test splits, and document heuristic score limitations.
- **Status**: Accepted (Phase 1).

### DEC-005: Privacy Default to Opt-In for Behavioral Signals
- **Context**: Client tracker collected mouse and scroll entropy and WebGL hints by default.
- **Decision**: In compliance with ePrivacy and GDPR consent principles, make behavioral telemetry and WebGL rendering hints opt-in by default. Honor both Do Not Track (`navigator.doNotTrack`) and Global Privacy Control (`navigator.globalPrivacyControl`).
- **Status**: Accepted (Phase 5).

### DEC-006: Middleware Package Module Format
- **Context**: Express consumers use CommonJS require(). Next.js and Cloudflare Workers use ESM import.
- **Decision**: The middleware package ships a single CJS build (the TypeScript compiler outputs CommonJS via module: CommonJS in tsconfig). This works for both require() (CJS) and bundlers that resolve the exports map (ESM consumers bundled by webpack/turbopack/esbuild). A true dual ESM/CJS build requires additional tooling (tsup or esbuild) which adds build complexity. Current approach is documented as CJS-only for Node environments; bundlers handle ESM consumers automatically.
- **Status**: Accepted (Phase 1). Full dual build deferred to Phase 8 when changesets and build tooling are established.

### DEC-007: Evidence Scoring Before a Learned Model
- **Context**: The first classifier stopped at the first matching rule, so one weak signal could decide the label and conflicting signals were never weighed.
- **Decision**: Keep a fast path for known facts and verified identities. Everything else goes through weighted evidence scoring with a softmax over five classes, a 0.60 minimum score and a 0.15 margin before a label is given. The weights are hand-set and every signal is listed in the event's evidence, so the decision can be read and audited. The decision model (Layer 4) replaces the hand-set weights once labeled traffic exists.
- **Status**: Accepted (Phase 1).

### DEC-008: Offline ASN Table from iptoasn.com
- **Context**: Datacenter versus residential detection needs an IP-to-ASN lookup on every request. Online lookup services add latency, cost and a third party that sees visitor IPs.
- **Decision**: Use the public-domain iptoasn.com combined table, loaded in memory and searched with a binary search. It is downloaded on first start (or by `scripts/refresh-asn-db.mjs`), checked for size before it replaces the old copy, and not committed to the repository. Network type comes from a list of hosting and VPN AS numbers that can be extended through known facts. Without the table, network signals are skipped rather than guessed.
- **Status**: Accepted (Phase 1).

### DEC-009: Server-Side Referral Detection
- **Context**: "Humans from AI answers" needs the visitor's referrer and `utm_source`. The ingestion request's own `Referer` header belongs to the page that sent the beacon, not to the visitor's previous page.
- **Decision**: The browser sensor and middleware send the visitor's referrer and `utm_source` in the payload. The server ignores the transport `Referer` header. `utm_source` wins over the referrer host, the referrer host is matched against known facts with a parent-domain walk, and navigation within the same site counts as direct.
- **Status**: Accepted (Phase 1).

### DEC-010: Known Facts in the Database, Defaults in Code
- **Context**: New AI products, referrer domains and crawler ranges appear faster than releases.
- **Decision**: Bundled defaults stay in code so the classifier works with no database. Facts stored in the `KnownFact` table are validated row by row, merged over the defaults and reloaded every 60 seconds. Invalid rows are skipped and counted, never applied. Overly broad facts (ranges wider than IPv4 /8 or IPv6 /16, short User-Agent tokens) are refused.
- **Status**: Accepted (Phase 1).

### DEC-011: Agent Test Harness Labels and Provenance
- **Context**: The decision model and the evaluation need labeled traffic for every vendor, mode and platform. Real agents can only be run by hand, and the container that builds this project cannot send traffic from vendor networks.
- **Decision**: The harness takes each visit's label from the page URL (`/h/<runId>/<cellId>/<visitId>/`), so real agents need no setup beyond being given a URL. Every record states its provenance: `simulated` (profile replayed with plain HTTP), `driven_browser` (Playwright) or `real_agent`. Only `real_agent` records count as real traffic; results on the other two are reported separately as pipeline checks. Synthetic addresses are inside the vendor's published range or in the RFC 5737 documentation blocks. The browser driver does not produce human labels by default, because a scripted browser is not a person. The vendor profiles that generate traffic are kept apart from the classifier's known facts, so the harness does not test the classifier against its own data. Each profile carries a basis (`documented`, `observed`, `assumed`). Real addresses seen by `harness serve` are used for lookups and not stored.
- **Status**: Accepted (Phase 2).

### DEC-012: Client Environment as a Separate Axis
- **Context**: A person and an agent can use the same OS, browser or in-app browser, and most AI traffic runs no JavaScript. Writing a rule for each combination of actor and environment does not scale.
- **Decision**: The classifier describes the client environment (OS, browser, mobile, in-app status and app) on its own, and returns it next to the actor label. The environment is stored in its own columns and used for breakdowns. It feeds the actor decision only through consistency checks (User-Agent against client hints) and a small in-app weight toward human, never as a label of its own. In-app apps are known facts (`in_app`, matched by Android package or User-Agent substring, never a regular expression). An `X-Requested-With` package only counts on a WebView User-Agent or when it names a known app, because scripts send `XMLHttpRequest` there and any client can send a package. The package is also a referral source when the visit has no referrer or `utm_source`, which is the usual case for Android in-app browsers. iOS has no in-app marker, so iOS WebViews are detected by shape and the app is named only when it adds a User-Agent token.
- **Status**: Accepted (Phase 2).

### DEC-013: AI Search Indexers as a Fifth Mode; Vendor Registry in Code
- **Context**: AI search indexers (OAI-SearchBot, Claude-SearchBot, PerplexityBot) crawl ahead of time to build an answer index. They are not training crawls and not fetches for one user's question, and site owners block them for different reasons (blocking an indexer removes the site from AI search answers; blocking a training crawler does not). Phase 2 also asks for every vendor's modes as data, including vendors that publish nothing.
- **Decision**: `search_index` is a fifth mode next to training crawl, user fetch, browser agent and link click (decided by the project owner). The actor label of these agents stays `ai_agent`; the mode is a separate field (`agentMode`) with the vendor (`vendorId`). A bundled vendor registry (`vendors.ts`) lists each vendor with all five modes, each an agent, an app or a gap with the reason, plus how each agent is identified and verified and the basis (`documented`, `observed`, `assumed`). The AI referrer, `utm_source` and app-package facts are derived from it, so one entry adds a vendor everywhere. User-Agent rules stay in `signatures.ts`; a test checks they agree with the registry, and the harness test checks that it only produces traffic for modes the registry lists. docs/VENDORS.md is generated from the registry. The registry is code, not database facts: modes and gaps change with releases, while referrers, tokens and ranges can still be added at runtime as known facts.
- **Status**: Accepted (Phase 2).

### DEC-014: Session Grouping and Label Revision
- **Context**: Phase 2 asks for session-level classification with labels revised over time. Some agents look human on one request and only show their pattern across several (timing, crawl width, no interaction).
- **Decision**: A session is the events of one site with the same masked IP and User-Agent, ended by a 30-minute gap. The key is a SHA-256 hash of those three values, so no cookie or client identifier is needed and raw IPs are never used. `classifySession` in the classifier is pure and synchronous, like `classify()`; storage lives in the dashboard. The session label combines the per-request score distributions with session evidence weights, using the same softmax, threshold and margin as request scoring. A verified request (IP range, reverse DNS) decides the session outright. Session confidence is capped at 0.85 because the weights are hand-set and unmeasured. Each label change is kept in a revision history (last 20). Request labels are never rewritten: the event keeps what was known when it arrived, and the session carries the later judgment.
- **Consequences**: Visitors behind one NAT with the same browser build share a session. Concurrent first requests can open two sessions; serializing this is left to the Phase 3 pipeline. The weights must be measured on multi-page harness visits before they are trusted.
- **Status**: Accepted (Phase 2).

### DEC-016: Review Queue Thresholds and What an Approval Changes
- **Context**: Phase 2 asks for a review queue for new identifiers and low-confidence sessions that feeds the known-facts cache and training data. The README requires a volume threshold, a per-site cap and treating visitor text as untrusted. Layer 4 (the decision model) does not exist yet, so there is no model probability to compare against a threshold.
- **Decision**: Three kinds of item. A `user_agent` item is a non-browser User-Agent whose request is unknown or below 0.6 confidence and not verified. An `asn` item is a datacenter network under the same conditions. A `session` item is a session with at least 3 requests whose label is unknown or at most 0.5 confidence; until Layer 4 exists, session confidence stands in for the model probability. Identifiers become `pending` after `REVIEW_MIN_COUNT` requests (default 5). Each site has at most `REVIEW_QUEUE_CAP` pending items (default 200) and `REVIEW_CANDIDATE_CAP` items still collecting (default 1000). Browser User-Agents are never queued as identifiers, because there are thousands of them and a label on one would also label humans. Approving a User-Agent adds a `user_agent_token` known fact (the token must appear in the User-Agent); approving a network adds an `asn` fact. Known facts are global, as before, so an approval on one site applies to all sites. Approving a session stores the label only and creates no fact. Approved labels are exported as NDJSON (`trafficpulse.review.label/1`) for Layer 4 training. Samples store no IP.
- **Consequences**: An admin's approval changes classification for every site on the instance. Approved items are kept after event retention so the labeled examples survive; pending and collecting items are pruned with events. The thresholds are fixed numbers until Layer 4 provides a calibrated probability.
- **Status**: Accepted (Phase 2).

### DEC-015: Web Bot Auth Verification on the Server, for Known Agents Only
- **Context**: Phase 2 asks for verification of signed agent requests. ChatGPT agent signs every request (Signature-Agent `"https://chatgpt.com"`) and Google-Agent signs some (`g="https://agent.bot.goog"`). Both cover `@authority` and `signature-agent` with Ed25519 keys published at `/.well-known/http-message-signatures-directory`. `classify()` must stay synchronous and pure, and verification needs a network fetch and a signature check.
- **Decision**: Parsing, choosing the `web-bot-auth` signature, the time window and the signature base are pure functions in the classifier. The server-side `WebBotAuthVerifier` fetches the key directory and checks the signature, and passes the outcome to `classify()` as `enrichment.signature`. The server fetches a directory only for Signature-Agent origins in the known facts (from the vendor registry, or the `signature_agent` fact kind). A visitor therefore cannot make the server request an address of its choosing, and no visitor data is sent. Fetches use HTTPS only, no redirects, a 3 s timeout and a 64 KB limit, and are cached by `Cache-Control` (1 minute to 24 hours). Keys are matched by RFC 7638 thumbprint or `kid`, and key `nbf`/`exp` are respected. A verified signature decides the label on the fast path (`verified`, vendor and mode from the registry), ahead of User-Agent rules, because it proves the sender independent of IP and User-Agent. A signature that names a known agent but fails (`invalid`, `expired`, `unknown_key`) and a signature from an unlisted agent are evidence against a human label. A directory that cannot be fetched (`error`) is no evidence either way. Signatures are checked only on visitor headers forwarded by server-side integrations, so the middleware now forwards `Host` for `@authority`; the browser sensor cannot see request headers.
- **Consequences**: A captured signature can be replayed against the same host until it expires (at most 24 hours; ChatGPT uses minutes), because the covered components do not include the path or a nonce check. Nonce tracking is left for later. The directory's own signature is not checked; HTTPS to a listed origin is trusted. Unlisted signers are not fetched even when their signature might be valid; a person adds them as known facts.
- **Status**: Accepted (Phase 2).

### DEC-017: Decision-Model Pilot Is a Report; Hold Out Whole Groups; Harness Shortcuts Are Separate Feature Groups
- **Context**: Phase 2 asks for an early pilot of decision models on harness traffic before Phase 4. The container that builds this project has no GPU, cannot reach Hugging Face and has no hosted-API key, so the open models and the hosted APIs cannot run here. The harness data is synthetic, and in places it encodes the label by construction: a human cell gets pointer movement and a long dwell time and an agent cell gets none; no agent cell has an AI, search or social referrer; all cloud browser agents run on Linux.
- **Decision**: The pilot is a report only (decided by the project owner). It chooses no default model, changes no classification and ships no model file, so the classifier version stays 3.3.0-evidence. Features are built in TypeScript from the classifier's own evidence code (`harness pilot-export`), so training and runtime read the same inputs. Training and evaluation are in Python (LightGBM, scikit-learn, ONNX Runtime) in `packages/harness/pilot`, because the repository has no ML toolchain in Node and ONNX is the runtime format chosen for the baseline. Evaluation holds out whole vendors, human platforms or script cells, never random events. Rows the fast path settles (a declared identity, verified or not, a verified identity, or an IP in a published vendor range) are left out of training and scoring. Features that identify a cell or mirror how the harness builds a profile are excluded. Referral, network type and behavior signals are tagged, and results are reported for four cumulative feature sets (`base`, `referral`, `network`, `behavior`). The `base` set is the headline; the others show how far the harness data can mislead. Jev, Laya, the shortlisted open models and the Google and OpenAI Decisions APIs are marked "not run" with the reasons and become roadmap items. The review queue export is not read, because it holds identifier and session labels, not per-request labels, and is empty here. The success measure is a measured comparison with the current classifier on accuracy, macro-F1, calibration error and latency, split by mode, platform and provenance. There is no pass threshold, because the data is synthetic (DEC-011).
- **Consequences**: On `base` features the learned models do not beat evidence scoring on this data (73.5% against 81.3% for the trees on the combined view). Adding the referral type makes them look better (86.9%), and adding behavior signals makes them perfect, and both come from the harness, not from real signal. Platform is a further shortcut the models learn (Linux means agent). The open subset has no crawler examples, so crawler accuracy is untested. Nothing in this pilot is enough to pick a default. The harness needs the shortcuts removed before a model comparison means anything.
- **Status**: Accepted (Phase 2).
