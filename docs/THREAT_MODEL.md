# TrafficPulse Threat Model

This document outlines the security architecture, trust boundaries, threat vectors, and mitigations implemented across TrafficPulse.

## Trust Boundaries

1. **Client / Browser Boundary**: All data received from client browsers or public web callers is strictly untrusted.
2. **Host Site Boundary**: Web applications consuming TrafficPulse middleware run in their own process spaces. Telemetry dispatch must not compromise host site availability.
3. **Database Boundary**: Direct database access is restricted to the dashboard backend. Raw API keys and admin credentials must never be written to logs or returned in list responses.

## Threats and Mitigations

| Threat Vector | Description | Implemented Mitigation |
|---|---|---|
| **Forged Client Classification** | Malicious clients submit fabricated `actorType` or `category` to disguise bot traffic. | Ingestion schema validation unconditionally strips all incoming classification claims. Classification is computed strictly server-side from verified evidence. |
| **IP Spoofing via Headers** | Attackers forge `X-Forwarded-For` or `X-Real-IP` to spoof crawler CIDRs. | Ingestion ignores proxy headers by default (`TRUST_PROXY=false`). When enabled, it reads the `X-Forwarded-For` entry `TRUSTED_PROXY_HOPS` from the right and validates addresses. Express middleware defaults `trustForwardedFor` to `false`, while Next.js defaults to `true` because Edge middleware has no socket address (set `false` if clients connect directly). The dashboard accepts a reported visitor IP only with a valid API key. Never expose the app port directly when `TRUST_PROXY=true`. |
| **Cross-Tenant Data Leakage** | Tenant A tries to read or change Tenant B events. | Queries require explicit `siteId` scoping. Admin endpoints require the admin key, a token, or an SSO user with the required role. Site-scoped tokens see only their assigned sites (DEC-042). New API keys use per-key salted async `scrypt` (`scrypt$<salt>$<hash>`). Production requires `API_KEY_SALT` to fail closed for legacy keys and site creation. Invalid keys return `401` and never fall back to site-ID lookup. |
| **Server-Side Request Forgery via Alert Webhooks** | An admin or stolen token points a webhook at an internal service or metadata address. | Webhook URLs must use HTTPS in production and cannot contain credentials. Local, private, link-local, NAT64, site-local, IPv4-compatible, and `.internal` hosts are rejected. The check resolves DNS before each send and follows no redirects. Messages carry counts only (DEC-044). |
| **Over-Broad Dashboard Access** | One shared admin secret grants full write and delete access to every user. | Roles (`viewer`, `analyst`, `admin`), site-scoped tokens stored as SHA-256 hashes and shown once, expiry, revocation, and an audit log cover admin-API changes (DEC-042). |
| **Forged or Replayed SSO Tokens** | A caller sends a made-up or foreign JWT in the SSO header. | The verifier checks signatures against JWKS using RS256, PS256, or ES256 only (`none` and HMAC are refused). It checks issuer, audience, expiry, and not-before with 60 s leeway. A user with no matching role rule gets no access unless `SSO_DEFAULT_ROLE` is set. |
| **Cross-Site Requests With SSO** | Another site induces a signed-in browser to send a change request through the proxy. | Changes made with SSO must carry a matching `Origin` (or `SSO_ALLOWED_ORIGINS`) or `Sec-Fetch-Site: same-origin`. Tokens and the admin key use headers, never cookies. |
| **Denial of Service (DoS)** | Attackers flood ingestion with large JSON bodies or high concurrency. | Ingestion enforces a 64 KB payload cap (`MAX_PAYLOAD_BYTES`), token-bucket or Redis rate limiting, bounded `scrypt` concurrency (`8`), and database timeouts. |
| **Telemetry Replay Attacks** | Attackers replay tracking requests to skew dashboard metrics. | Ingestion checks `X-Idempotency-Key`. Duplicate submissions return HTTP 200 without duplicate rows or inflated counters. |
| **Host Site Cascading Failure** | A TrafficPulse outage blocks or slows the host site. | Middleware adapters fail open and do not block responses. Requests time out after 3,000 ms and retry at most twice. |
| **PII and Credential Leakage in Logs** | Tokens, user identifiers, or IP addresses appear in server logs. | The structured JSON logger sanitises metadata recursively, strips authorisation headers, cookies, query strings, fragments, and URL userinfo, and masks IP addresses. |
| **Event Injection / Data Poisoning** | A caller with a public `siteId` posts fake events. | Keyed requests need a valid key for that site. Unkeyed browser beacons need a matching `Origin`, IP limit, and per-site ceiling, and receive only `{ success, eventId }`. Set `REQUIRE_API_KEY=true` if only server-side middleware sends events. |
| **Forged Edge Fingerprints** | A visitor sends `tp-ja4` or `tp-edge` headers to fake a fingerprint or Tier 3 site. | Ingestion reads edge headers only with a valid API key. Express and Next.js middleware drop them unless `trustEdgeHeaders` is set. The Cloudflare Worker wrapper builds edge headers only from `request.cf`. |
| **Queue Poisoning or Overflow** | Someone with Redis access adds jobs, or a flood fills the queue. | Only the server writes to the stream. Protect Redis with a password, internal networking, and `rediss://` where needed. Jobs re-run the pipeline. When the queue is full, ingestion falls back inline. Failed jobs move to the dead-letter stream without IP or headers (DEC-036). |
| **Signed Request Replay Across Instances** | A captured signed request is sent again to another instance. | Redis shares nonces when `REDIS_URL` is set (DEC-035). On nonce-store errors, verification fails closed (`status: 'error'`, `reason: 'nonce_store_error'`). |
| **Duplicate Sessions From Concurrent Requests** | Simultaneous first requests split a visit into multiple sessions. | Session creation runs under a per-visitor lock (in process plus a PostgreSQL advisory lock) (DEC-034). |
| **Forged Client Signals** | A scraper sends high mouse entropy or interaction counts. | Client signals only adjust confidence or flag conflicts. They never prove a human visitor. Treat `human_browser` results from unkeyed beacons as unverified. |
| **Authentication Cost DoS** | An attacker sends random API keys to burn CPU on `scrypt`. | Keys failing the format check skip `scrypt`. Derivation is async, capped at 8 concurrent operations, and guarded by `invalidKeyRateLimiter`. Failed derivations are never cached. |

