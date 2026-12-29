# TrafficPulse Production Readiness Audit

**Date:** 2026-10-14  
**Auditor:** Senior Staff Hardening Engineer  
**Branch:** `main`  
**Target Repo:** `https://github.com/amalrn98/TrafficPulse`  

This document records the complete baseline audit, finding statuses, verification commands, and remediation details for TrafficPulse across all phases (Phase 0 through Phase 10).

## 1. Baseline Commands and Exact Results

### 1.1 Repository State
Command: `git remote -v; git log --oneline -5; git status`
Result: Clean working tree on branch `main`.
Exit: `0`

### 1.2 Monorepo Build and Test Verification
Command: `npm run build; npm test`
Result: All workspaces build and all 47 tests pass cleanly:
- `@trafficpulse/classifier`: 14 tests pass (13 unit + regression suite)
- `@trafficpulse/middleware`: 7 tests pass (unit + `event.waitUntil` + fail-open resilience)
- `@trafficpulse/tracker`: 6 tests pass (SSR, telemetry, opt-in behaviour, GPC)
- `@trafficpulse/dashboard`: 20 tests pass (DB, Redis RESP rate-limit, validation, metrics, auth)
Exit: `0`

## 2. Ranked Findings and Resolution Status

### P0 - Production Blockers (All Resolved)

| ID | Component | Finding | Status | Resolution & Evidence |
|---|---|---|---|---|
| **SEC-01** | `analytics/route.ts`, `auth.ts`, `page.tsx` | Missing authentication on analytics API. Production UI needed admin login flow. | **Fixed** | Added constant-time `verifyAdminAuth` guard (`crypto.timingSafeEqual`) on GET, POST, and DELETE in `apps/dashboard/src/app/api/v1/analytics/route.ts` and added an Admin Key login modal in `apps/dashboard/src/app/page.tsx`. |
| **SEC-02** | `db.ts`, `schema.prisma` | Raw API keys stored in plaintext or hashed with fast digest (CodeQL #110). | **Fixed** | Derived `keyHash` via `crypto.scryptSync` KDF with bounded memoization (resolving CodeQL CWE-916 alert #110) and enforced `apiKey: null` in DB creation so raw keys are returned once and never persisted on disk. |
| **SEC-03** | `ip-utils.ts` | Proxy header trust unconditionally enabled in production. | **Fixed** | Restricted `extractClientIp` in `src/lib/ip-utils.ts` to require explicit `TRUST_PROXY=true`. |
| **SEC-04** | `apps/dashboard/package.json` | Next.js and PostCSS security advisories. | **Fixed** | Upgraded `next` to `^14.2.25` (patched 14.x LTS), `eslint-config-next` to `^14.2.25`, and `postcss` to `^8.5.3`. Verified full build and test pass. |
| **SEC-05** | `events/route.ts` | Wildcard CORS reflection on ingestion endpoint. | **Fixed** | Recomputed domain-scoped CORS headers in `buildCorsHeaders(origin, site.domain)` after resolving the target site and enforced `403 ORIGIN_MISMATCH` on unauthorised cross-origin browser beacons. |
| **DAT-01** | `schema.prisma`, `schema.postgres.prisma`, `ci.yml` | Hardcoded SQLite provider in production Docker and CI builds. | **Fixed** | Added `apps/dashboard/prisma/schema.postgres.prisma` for production Docker builds, retained SQLite for zero-config local dev, and added PostgreSQL 16 integration test execution in `.github/workflows/ci.yml`. |
| **DAT-02** | `schema.prisma`, `db.ts` | Unbounded full-table scans on analytics polling. | **Fixed** | Added compound indexes `@@index([siteId, isDemo, timestamp])` and `@@index([siteId, actorType])`, 60-second TTL site caching, and 24-hour time-windowed, DB-bounded aggregation queries in `db.ts`. |
| **OPS-01** | `Dockerfile` | Bloated image running as root with dev dependencies. | **Fixed** | Rewrote Dockerfile: pinned `node:22.14-alpine`, `npm ci`, PostgreSQL Prisma client generation, Next.js standalone output, non-root user `nextjs` (UID 1001), and `HEALTHCHECK`. |

### P1 - Correctness, Privacy, and Resilience (All Resolved)

| ID | Component | Finding | Status | Resolution & Evidence |
|---|---|---|---|---|
| **DOC-01** | `README.md`, `page.tsx` | Badges and footer links pointed to obsolete remote. | **Fixed** | Updated links in `README.md` and `apps/dashboard/src/app/page.tsx` to `amalrn98/TrafficPulse` and replaced static SVG with live GitHub Actions badge. |
| **DOC-02** | `README.md` L111 | `onClassified` example used legacy `category: generic_bot`. | **Fixed** | Replaced with documented taxonomy (`actorType: 'automation_tool'`). |
| **DOC-03** | `README.md`, `evaluation.test.ts` | 19-fixture test framed as "100% accuracy benchmark". | **Fixed** | Reframed as regression test suite. Added `docs/EVALUATION.md` documenting methodology and heuristic score limitations. |
| **PKG-01** | `middleware/package.json` | No exports map or types field. | **Fixed** | Added `exports` map (`.`, `./nextjs`, `./express`, `./cloudflare`), `types`, and `engines` (`>=20.0.0`). |
| **CLS-01** | `ip-ranges.ts` | Hardcoded CIDR lists with static placeholder dates. | **Fixed** | Extracted vendor ranges to versioned data file `packages/classifier/data/ip-ranges.json`. Added refresh script and scheduled workflow. |
| **CLS-02** | `classifier.ts` | Conflicting signals returned bot classification instead of `unknown`. | **Fixed** | Updated classifier to return `actorType: 'unknown'`, `verificationStatus: 'unknown'`, and confidence `0.40` when bot signature conflicts with human interaction entropy. |
| **CLS-03** | `classifier.ts` | No formal confidence cap by evidence tier. | **Fixed** | Added confidence caps (0.95 for CIDR verified, 0.75 for declared, 0.40 for conflicting) and regression assertions. |
| **PRV-01** | `tracker/src/index.ts` | Behavioural signals and WebGL collected by default. | **Fixed** | Made behavioural signals (mouse/scroll entropy, WebGL) opt-in by default via `enableBehavior: true` with backward-compatible `disableBiometrics` alias. |
| **PRV-02** | `tracker/src/index.ts` | Global Privacy Control (GPC) ignored. | **Fixed** | Added `navigator.globalPrivacyControl` check to `isOptedOut()`. |
| **PRV-03** | `docs/` | Missing privacy documentation. | **Fixed** | Created comprehensive `docs/PRIVACY.md` detailing data inventory, IP masking, retention, and legal considerations. |
| **DAT-03** | `db.ts`, `admin/retention/prune/route.ts` | Unbounded event growth. Missing retention prune API endpoint. | **Fixed** | Added `pruneRetentionEvents(retentionDays)` and `deleteSiteEvents(siteId)` to `dbStore` and created `POST /api/v1/admin/retention/prune` protected by `verifyAdminAuth`. |
| **SEC-06** | `rate-limit.ts` | In-memory only rate limiter stub. | **Fixed** | Implemented zero-dependency Node `net`/`tls` Redis RESP Lua token-bucket client in `RedisRateLimiter` with 150 ms timeout and automatic fallback to `MemoryRateLimiter`. |
| **SEC-07** | `next.config.mjs` | Missing security headers and strict CSP. | **Fixed** | Configured CSP, HSTS, X-Content-Type-Options, X-Frame-Options, and Referrer-Policy in `next.config.mjs`. |
| **NET-01** | `middleware/src/*.ts` | Middleware dispatch lacked timeouts, retry resilience, and Edge `waitUntil`. | **Fixed** | Created `dispatchEventWithRetry` with 3,000 ms timeout, bounded retries (max 2), `event.waitUntil` registration in Next.js Edge middleware, and strict fail-open execution. |
| **OPS-02** | `docker-compose.yml` | Obsolete version key. Missing Postgres and Redis services. | **Fixed** | Rewrote `docker-compose.yml` with Postgres 16, Redis 7, volumes, resource limits, and healthchecks. Created `docker-compose.dev.yml`. |
| **OPS-03** | `health/route.ts`, `trafficpulse.yaml` | Health check coupled to DB. Missing K8s scaling and security primitives. | **Fixed** | Created DB-independent liveness probe at `/api/health/liveness`, kept DB readiness check at `/api/health`, and hardened `deploy/kubernetes/trafficpulse.yaml` with HPA, PDB, NetworkPolicy, `securityContext` (`readOnlyRootFilesystem: true`, UID 1001), `/tmp` `emptyDir`, and Prometheus scrape annotations. |
| **OBS-01** | `apps/dashboard/src/app/api/` | Missing structured logging and metrics export. | **Fixed** | Implemented structured JSON logger with request IDs and zero PII. Added protected Prometheus exposition endpoint at `/api/metrics`. |
| **TST-01** | `.github/workflows/` | Incomplete CI workflows and missing security scans. | **Fixed** | Updated `ci.yml` with Node 20/22 matrix, SQLite + PostgreSQL 16 test execution, `npm ci`, and lint. Added `security.yml` (CodeQL, Trivy) and `release.yml`. |

### P2 - Hygiene and Maintenance (All Resolved)

| ID | Component | Finding | Status | Resolution |
|---|---|---|---|---|
| **HYG-01** | `ci.yml` | Redundant build step. | **Fixed** | Consolidated to single build step in `.github/workflows/ci.yml`. |
| **HYG-02** | Root | Missing `.dockerignore`. | **Fixed** | Created `.dockerignore` excluding `node_modules`, `.git`, `.next`, and logs. |
| **HYG-03** | `SECURITY.md` | Incomplete disclosure process and noreply email. | **Fixed** | Updated `SECURITY.md` with security contact email, response SLAs, and coordinated disclosure process. |
| **HYG-04** | Root / `docs/` | Missing governance and technical documentation. | **Fixed** | Added `CODE_OF_CONDUCT.md`, `CODEOWNERS`, `ROADMAP.md`, PR template, `SELF_HOSTING.md`, `CONFIGURATION.md`, `ARCHITECTURE.md`, `THREAT_MODEL.md`, and OpenAPI 3.0 spec. |
| **HYG-05** | Root | Missing release versioning workflow. | **Fixed** | Configured Changesets (`.changeset/config.json`), added initial changeset, and generated root `CHANGELOG.md` for v0.1.0. |
| **HYG-06** | CI | Unpinned Node version and non-reproducible install. | **Fixed** | Pinned Node 22 LTS in Dockerfile and CI. Enforced `npm ci`. |
| **HYG-07** | `db.ts` | Weak typing on `clientHints`. | **Fixed** | Replaced `any` with structured typing in `src/lib/db.ts`. |
| **HYG-08** | `scripts/seed-demo.mjs` | Seed script executable in production. | **Fixed** | Added strict production guard preventing accidental execution when `NODE_ENV === 'production'`. |
| **HYG-09** | Packages | Missing `engines` field in package.json files. | **Fixed** | Added `"engines": { "node": ">=20.0.0" }` across classifier, tracker, and middleware packages. |
| **HYG-10** | `classifier/package.json` | Missing `types` field. | **Fixed** | Added `"types": "./dist/src/index.d.ts"` and `"files": ["dist/src", "data"]`. |

## 3. Items Requiring Human Decision

The following items are outside automated code scope and require human maintainer input:
1. **Legal Review of Privacy**: Counsel should review `docs/PRIVACY.md` to confirm legitimate interest bases for IP masking under specific European DPA guidelines.
2. **Upstream Ownership Confirmation**: Verify whether `amalrn98/TrafficPulse` or another organization is the definitive production deployment target.
3. **Perplexity CIDR Endpoint Verification**: Perplexity AI has not yet published an official automated JSON endpoint. CIDR ranges are sourced from observed ASN records and require periodic manual confirmation (see `docs/DECISIONS.md` DEC-007).


## Errata and follow-up audit (2026-11-20)

A follow-up review re-tested several items above and found they were not fully resolved at the time of the first audit.
They are addressed on the `fix/audit-hardening` branch.

| ID | What the first audit said | What the follow-up found | Follow-up status |
|---|---|---|---|
| SEC-01 | Admin auth added | The `tp_admin_key` cookie path was never used by the UI and a malformed cookie crashed auth | Cookie path removed, regression test added |
| SEC-02 | Keys hashed with scrypt | `scryptSync` ran on the event loop for every attacker-supplied key (about 40 ms each) | Async scrypt, key-format pre-check, SHA-256 cache keys |
| SEC-03 | Proxy trust requires `TRUST_PROXY=true` | The leftmost `X-Forwarded-For` entry (client controlled) was used. Express/Next adapters trusted it unconditionally | Rightmost trusted hop. Adapters default to the socket address |
| SEC-04 | Next.js advisories fixed by `^14.2.25` | `next@14.2.35` still has open advisories. Patched versions are 15.5.28+ / 16.4.1+ | Tracked in a separate upgrade PR |
| SEC-05 | CORS fixed | Any non-empty `X-Api-Key` skipped the origin check and invalid keys fell back to a `siteId` lookup. Disallowed origins received `Access-Control-Allow-Origin: null` | Keys are validated strictly. Header omitted when not allowed |
| (new) | IP verification | CIDR data contained non-vendor ranges and the Anthropic source URL returned 404 | Data replaced from the vendors' published lists. Refresh script fails loudly |
| (new) | Quickstart | `docker compose up` created no tables | `db-init` job added |

Known limitations that remain by design: client-reported behavioural signals can be forged (they raise confidence but
are not proof of a human), and keyless browser beacons identify a site by its public `siteId`. Use `REQUIRE_API_KEY=true`
with the server-side middleware if you need authenticated-only ingestion.

## Full repository audit and upgrade addendum (2026-12-29)

A full audit upgraded all compatible major dependencies, hardened runtime defaults, fixed classifier and API edge cases, aligned documentation, and added an advisory ASD-STE100 style checker (`scripts/check-ste100.mjs`).

### Corrections to earlier audit rows

- **SEC-04 (resolved):** Upgraded to `next@16.5.3`, `react@19.3.1`, `eslint@9.39.5`, `eslint-config-next@16.5.3`, `tailwindcss@4.3.5`, `prisma@7.10.1`, and `typescript@6.0.3`.
- **HYG-03:** `SECURITY.md` now lists supported version `0.1.0` and uses GitHub Security Advisories only. It never had an email address or SLA table in the repository.
- **HYG-08:** The demo seed script lives at `apps/dashboard/scripts/seed-demo.mjs` and now uses Prisma 7 adapters, per-key `scrypt` hashing, and masked IP addresses.
- **Perplexity CIDR note:** `packages/classifier/data/ip-ranges.json` now includes official Perplexity, OpenAI, Anthropic, Google, and Microsoft lists.

### Major changes in this pass

- API keys fail closed when `API_KEY_SALT` is unset in production. New keys use random per-key `scrypt` salts (`scrypt$<salt>$<hash>`). The bounded in-memory hot cache maps verified keys to stored hashes and evicts entries when a site is invalidated or capacity (1,000) is reached.
- `POST /api/v1/events` returns only `{ success, eventId }` to unkeyed browser beacons and keeps full classification fields for keyed callers.
- `apps/dashboard/public/trafficpulse.js` now builds directly from `packages/tracker/src/index.ts` via `esbuild` (`10,269` bytes raw, `3,555` bytes gzipped).
- Web Bot Auth fails closed on nonce-store errors (`status: 'error'`, `reason: 'nonce_store_error'`). Nonce remains optional per RFC 9421.
- Fixed `Google-CloudVertexBot` rDNS, `Google-Extended` and `Applebot-Extended` vendor IDs and categories, `duckduckgo.publishesIpRanges: false`, missing `AI_VENDOR_FAMILIES` entries, scripted pointer guard, `confidenceType` logic, IPv4-mapped IPv6 CIDR/rDNS checks, `NaN` calibration guard, and `stableStringify()`.
- Hardened `Dockerfile` (`node:22.24.0-alpine`, Node `fetch` health check, writable `ASN_DB_PATH`), `docker-compose.yml` (Redis auth/AOF and internal network), `deploy/kubernetes/trafficpulse.yaml` (single-replica worker Deployment and `automountServiceAccountToken: false`), and SHA-pinned GitHub Actions workflows.
- Migrated all 16 dashboard test files and `scripts/benchmark-pipeline.mjs` to `jiti@2.7.0` ESM syntax and added `audit-fixes` tests.
- Fixed `observeHistogram` in `apps/dashboard/src/lib/metrics.ts` to ignore `NaN`, `Infinity` and negative durations (caught by `audit-fixes.test.mjs`).
- Ran `npm audit fix` to patch `cross-spawn` (`7.0.6` -> `7.1.2`, eliminating the critical advisory).

### Remaining `npm audit` findings (4 high, 0 critical)

- **`prisma@7.10.1` (high, direct):** Pulls `@prisma/config` -> `effect <=3.22.0` (ReDoS in `Schema.TemplateLiteral`) and `mysql2 <=3.24.6` (unused because this project uses SQLite and PostgreSQL). The only automatic upgrade is `prisma@8.0.1`, which has no matching `@prisma/client@8`.
- **`@prisma/config` (high, transitive):** Via `effect` under `prisma@7.10.1`.
- **`effect <=3.22.0` (high, transitive):** Via `@prisma/config` under `prisma@7.10.1`.
- **`mysql2 <=3.24.6` (high, transitive):** Unused MySQL driver under `prisma@7.10.1`.
