# Configuration Reference

Complete reference of all environment variables supported by TrafficPulse components.

## Dashboard Environment Variables

| Variable | Type | Default | Description |
|---|---|---|---|
| `DATABASE_URL` | String | `file:./dev.db` (development only) | Prisma database connection URL (PostgreSQL for production, SQLite for local dev). **Required in production**: the server refuses to start without it. |
| `ADMIN_API_KEY` | String | *Required in prod* | Break-glass admin secret: role admin on every site. Create role-limited tokens with `POST /api/v1/admin/tokens` for daily use (DEC-042). |
| `SSO_JWKS_URL` | String | *None* | JWKS URL of the identity provider or proxy (for example `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`). Turns SSO on together with the next two. Must be https in production. |
| `SSO_ISSUER`, `SSO_AUDIENCE` | String | *None* | Expected `iss` and `aud` claims of the forwarded JWT. |
| `EXPORT_MAX_ROWS` | Number | `1000000` | Most rows per `GET /api/v1/export/events` request (DEC-043). |
| `EXPORT_WORKER` | Boolean | `false` | Run the hourly object-storage export in this process. Set it on one process only. Needs the `EXPORT_S3_*` settings ([EXPORTS.md](EXPORTS.md)). |
| `EXPORT_S3_ENDPOINT`, `EXPORT_S3_BUCKET` | String | *None* | S3-compatible endpoint (S3, R2, GCS, MinIO) and bucket. Requests are path-style and must use https in production unless `EXPORT_S3_ALLOW_HTTP=true`. |
| `EXPORT_S3_REGION` | String | `us-east-1` | Signing region (`auto` for R2). |
| `EXPORT_S3_ACCESS_KEY_ID`, `EXPORT_S3_SECRET_ACCESS_KEY` | String | *None* | Key with write access to the bucket and prefix. |
| `EXPORT_S3_PREFIX` | String | `trafficpulse/` | Key prefix. Letters, digits and `_ . / = -` only. |
| `EXPORT_INTERVAL_MIN`, `EXPORT_LAG_MIN` | Number | `15`, `10` | How often the worker runs, and how old an hour must be before it is written. Events stored later than that are not exported. |
| `SESSION_SWEEP` | Boolean | `true` | Every 30 seconds, judge recent quiet sessions again for evidence that needs a delay: a page view from a hosting network whose sensor beacon never came (DEC-046). Safe in several processes. |
| `ALERT_WORKER` | Boolean | `false` | Check alert rules in this process and send webhooks. Set it on one process only ([ALERTS.md](ALERTS.md), DEC-044). |
| `ALERT_INTERVAL_SEC` | Number | `60` | How often the alert worker checks rules (at least 10). |
| `ALERT_WEBHOOK_SECRET` | String | *None* | Signs JSON alert messages: `X-TrafficPulse-Signature: t=...,v1=HMAC-SHA256("<t>.<body>")`. |
| `ALERT_ALLOW_HTTP`, `ALERT_ALLOW_PRIVATE` | Boolean | `false` | Allow http webhook URLs in production, and webhook URLs on private, loopback or internal hosts. |
| `EXPORT_START` | ISO time | 24 hours before start | Where a site with no export cursor starts (or its creation hour, if later). |
| `SSO_JWT_HEADER` | String | `cf-access-jwt-assertion` | Header that carries the JWT. Use `authorization` for a proxy that sends `Authorization: Bearer <id token>` (oauth2-proxy with `--pass-authorization-header`). |
| `SSO_ROLE_MAP` | String | *None* | Comma-separated rules: `email:a@corp.com=admin`, `domain:corp.com=viewer`, `group:tp-analysts=analyst`. The highest matching role wins. |
| `SSO_DEFAULT_ROLE` | `viewer` / `analyst` / `admin` | *None* | Role for a signed-in user who matches no rule. Unset means no access. |
| `SSO_EMAIL_CLAIM`, `SSO_GROUPS_CLAIM` | String | `email`, `groups` | Claim names. |
| `SSO_ALLOWED_ORIGINS` | String | *None* | Extra origins allowed to make changes with SSO, besides the dashboard's own host. |
| `METRICS_AUTH_TOKEN` | String | Value of `ADMIN_API_KEY` | Bearer token required to scrape `/api/metrics`. |
| `METRICS_PUBLIC` | Boolean | `false` | When `true`, enables unauthenticated scraping on `/api/metrics` for internal VPC monitoring. |
| `TRUST_PROXY` | Boolean | `false` | When `true`, the client IP is read from `CF-Connecting-IP`, `X-Forwarded-For` or `X-Real-IP`. Only enable when every request passes through your own reverse proxy and the app port is not reachable directly. When `false`, no client IP is available for per-IP limits or IP verification. |
| `TRUSTED_PROXY_HOPS` | Number | `1` | Number of trusted proxies in front of the app. The client IP is the `X-Forwarded-For` entry this many positions from the right (the leftmost entries are client-controlled and ignored). Only used when `TRUST_PROXY=true`. |
| `REQUIRE_API_KEY` | Boolean | `false` | When `true`, every ingestion request must carry a valid site API key. This disables keyless browser beacons, so the JavaScript tracker stops working. Use it when events come only from server-side middleware. |
| `API_KEY_SALT` | String | *Built-in default* | Salt for API key hashing. Set a random value (`openssl rand -hex 16`) **before creating your first site**. Changing it later invalidates existing keys. |
| `INGEST_SITE_RPS` | Number | `300` | Sustained ingestion rate ceiling per site (requests per second). |
| `INGEST_SITE_BURST` | Number | `1200` | Burst allowance for the per-site ingestion ceiling. |
| `POSTGRES_PASSWORD` | String | *Required for docker compose* | Password for the bundled PostgreSQL service. `docker-compose.yml` builds `DATABASE_URL` from it. |
| `REDIS_URL` | String | *None* | Redis connection string (Redis 6.2 or later: the nonce store uses `SET ... PXAT` and the queue uses `XPENDING ... IDLE`). Used for distributed rate limiting, the shared Web Bot Auth nonce table and the ingest queue. |
| `INGEST_MODE` | `inline` / `queue` | `inline` | `queue` sends accepted events to a Redis Stream and answers `202`; needs `REDIS_URL`. The job holds the unmasked IP while queued (DEC-036). |
| `INGEST_WORKER` | Boolean | `false` | Starts the queue worker in this server process. |
| `INGEST_QUEUE_MAX_LENGTH` | Number | `100000` | At this many queued jobs the route processes events inline. |
| `INGEST_VISIBILITY_MS` | Number | `60000` | A job not acknowledged in this time is reclaimed by another worker. |
| `INGEST_MAX_DELIVERIES` | Number | `5` | After this many tries a job goes to the dead-letter stream `tp:ingest:dead`. |
| `INGEST_WORKER_CONCURRENCY` | Number | `4` | Jobs processed at once per worker. |
| `INGEST_STREAM` | String | `tp:ingest` | Stream name. |
| `WEB_BOT_AUTH_NONCE_STORE` | `redis` / `memory` | `redis` when `REDIS_URL` is set | Where used signature nonces are kept (DEC-035). |
| `LIVE_UPDATES` | Boolean | `true` | `false` turns off the dashboard's live-update stream; the dashboard then polls. |
| `LIVE_MAX_STREAMS` | Number | `50` | Open live-update streams per process. |
| `CLICKHOUSE_URL` | String | *None* | HTTP address of ClickHouse. Turns the analytics copy on (DEC-037). |
| `CLICKHOUSE_DATABASE`, `CLICKHOUSE_TABLE` | String | `trafficpulse`, `events` | Letters, digits and underscores only. |
| `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD` | String | *None* | Sent as HTTP headers. |
| `DECISION_MODEL` | `off` / `tree` / `systemone` / `gemini` | `off` | Decision model (Layer 4, DEC-039). Asked only about requests evidence scoring decided. |
| `DECISION_MODEL_MODE` | `shadow` / `unknown_only` / `open` | `shadow` | `shadow` stores the answer and keeps the label. `unknown_only` lets it label what evidence scoring left `unknown`. `open` lets it change any label not settled by the fast path or hard evidence. |
| `DECISION_MODEL_SCOPE` | `all` / `no_script_residential` | `all` | Which requests the model is asked about. `no_script_residential` asks only about requests without sensor signals from a residential or mobile network, where the hosted model helped in run 2 (DEC-046). |
| `DECISION_MODEL_PATH` | String | *None* | Tree model file (`trafficpulse.tree-model/1`, from `packages/harness/pilot/export_model.py`). Required for `tree`. |
| `DECISION_MODEL_URL`, `DECISION_MODEL_NAME` | String | *None*, `systemone` | Base URL and name of a server that answers `POST /v1/systemone`. Required for `systemone`. |
| `GEMINI_API_KEY` | String | *None* | Key for the Gemini Decisions API (`gemini`). Can instead be added by the proxy as a network secret. |
| `DECISION_MODEL_TIMEOUT_MS` | Number | `50` (tree), `200` (others) | After this the evidence-scoring label stands. |
| `DECISION_MODEL_CONFIDENCE` | `heuristic` / `model` | `heuristic` | `model` replaces the confidence with the tree model's calibrated probability of the final label (`confidenceType: calibrated`, DEC-040). Ignored, with a log line, unless the model file has a calibration with a held-out spread of at least 0.02 and was trained on real rows (or `DECISION_MODEL_ALLOW_SYNTHETIC=true`). |
| `DECISION_MODEL_CALIBRATION` | Boolean | `true` | `false` makes the tree backend answer with raw probabilities even when the file has a calibration. |
| `DECISION_MODEL_SEND_VISITOR_DATA` | Boolean | `false` | Must be `true` for a backend that sends request data off the machine (Gemini, or a `/v1/systemone` server that is not localhost). Owner decision; see DEC-022 and DEC-039. |
| `DECISION_MODEL_ALLOW_SYNTHETIC` | Boolean | `false` | Lets a tree model trained only on synthetic harness rows change labels. Without it such a model runs in shadow mode. |
| `RETENTION_DAYS` | Number | `90` | Automatic data retention lifecycle limit in days. Events older than this are purged. |
| `PORT` | Number | `3000` | HTTP port on which the dashboard server listens. |
| `NODE_ENV` | String | `development` | Runtime environment (`production`, `development`, or `test`). |
| `ASN_DB_PATH` | String | `data/asn/ip2asn-combined.tsv.gz` | Path to the iptoasn.com IP-to-ASN table (gzipped or plain TSV), relative to the working directory. Used for datacenter, VPN and residential IP detection. Without it, network type is `unknown` and those signals are skipped. |
| `ASN_DB_URL` | String | `https://iptoasn.com/data/ip2asn-combined.tsv.gz` | Where to download the table from. |
| `ASN_DB_AUTO_DOWNLOAD` | Boolean | `true` | When the table is missing, download it once in the background on first start. Set `false` for air-gapped installs and run `node scripts/refresh-asn-db.mjs` instead (for example from a daily cron job). The server re-reads the file within 10 minutes of it changing. |
| `RDNS_ENABLED` | Boolean | `true` | Forward-confirmed reverse DNS for declared crawlers that publish it. Set `false` if the server cannot make DNS queries. |
| `RDNS_TIMEOUT_MS` | Number | `300` | Timeout for each reverse and forward DNS lookup. Results are cached for 24 hours (failures for 1 hour). |
| `WEB_BOT_AUTH_ENABLED` | Boolean | `true` | Verify signed agent requests (Web Bot Auth) forwarded by server-side integrations. The server fetches key directories only for Signature-Agent origins in the known facts (bundled: `https://chatgpt.com`, `https://agent.bot.goog`). Set `false` if the server cannot make outbound HTTPS requests. |
| `WEB_BOT_AUTH_NONCE_CAPACITY` | Number | `10000` | Most Web Bot Auth nonces kept in memory to catch a replayed signature (DEC-029). The table is per process and lost on restart. `0` turns nonce tracking off. |
| `WEB_BOT_AUTH_TIMEOUT_MS` | Number | `3000` | Timeout for fetching a key directory. Directories are cached by their `Cache-Control` max-age (1 minute to 24 hours, 1 hour by default); failed fetches are cached for 5 minutes. |
| `REVIEW_MIN_COUNT` | Number | `5` | Requests a User-Agent or network must reach before it appears in the review queue. |
| `REVIEW_QUEUE_CAP` | Number | `200` | Maximum pending review items per site. Further items keep collecting until space frees up. |
| `REVIEW_CANDIDATE_CAP` | Number | `1000` | Maximum items still collecting per site. New identifiers beyond this are not tracked. |
| `KNOWN_FACTS_REFRESH_SEC` | Number | `60` | How often each instance re-reads the known-facts table. Changes made through the admin API apply on the receiving instance at once. |

## Middleware Configuration

Configuration options accepted by `withTrafficPulse` (Next.js), `createTrafficPulseMiddleware` (Express), and `trafficPulseWorker` (Cloudflare):

| Option | Type | Required | Description |
|---|---|---|---|
| `siteId` | String | Yes | Unique site identifier registered in TrafficPulse. |
| `apiKey` | String | No | Site API key for authenticated server-to-server dispatch. |
| `apiHost` | String | Yes | Base URL of your TrafficPulse instance (e.g., `https://analytics.company.com`). |
| `timeoutMs` | Number | No (Default: 3000) | Timeout for asynchronous telemetry dispatch. |
| `maxRetries` | Number | No (Default: 2) | Maximum retry attempts with exponential backoff on transient network failures. |
| `ignoredPaths` | Array | No | URL path prefixes to bypass without classification or telemetry logging. The Express adapter matches whole path segments (`/static` matches `/static/a.js`, not `/staticfoo`); the Next.js and Cloudflare adapters match plain string prefixes. |
| `trustForwardedFor` | Boolean | No | Express and Next.js only. Whether to read the visitor IP from `X-Forwarded-For` / `X-Real-IP`. **Express default: `false`** (the socket address is used). **Next.js default: `true`**, because Next middleware has no socket address; set `false` if clients can reach your server directly. When enabled, the rightmost entry (appended by your own proxy) is used, not the client-supplied leftmost one. Cloudflare Workers always use `CF-Connecting-IP`. |
| `trustEdgeHeaders` | Boolean | No (Default: false) | Express and Next.js only. Forward the `tp-*` edge fingerprint headers set by a CDN rule ([docs/EDGE.md](EDGE.md)). Off by default, because a visitor who can reach the origin could send them. The Cloudflare Worker wrapper needs no option: it builds them from `request.cf`. |
| `onClassified` | Function | No | Custom defense hook called immediately after classification (e.g. for blocking bots). |

Server-side middleware forwards the visitor IP and a few request headers (`accept`, `accept-language`, `sec-ch-ua`) with each event. The dashboard uses them **only when the request carries a valid API key**; keyless requests are classified from the connection itself.

## Client Tracker Configuration

Attributes accepted by the `<script>` tag or constructor options for `TrafficPulseTracker`:

| Attribute | Type | Default | Description |
|---|---|---|---|
| `data-site-id` | String | *Required* | Site identifier. |
| `data-api-host` | String | Host origin | Ingestion API base URL. The tracker appends `?siteId=` to the events URL so the server can answer the CORS preflight for the right domain. |
| `data-auto-track` | Boolean | `true` | Automatically track page views on load. |
| `data-respect-dnt` | Boolean | `true` | Honor Do Not Track (DNT) and Global Privacy Control (GPC). |
| `data-enable-behavior` | Boolean | `false` | Opt-in to mouse/scroll entropy, pointer path shape, click check and WebGL telemetry (GDPR/ePrivacy compliant). The environment checks (booleans) do not need it. |
| `data-disable-biometrics` | Boolean | `true` | *Deprecated alias* for backward compatibility. |


## Known facts

Known facts are the classifier's first layer: referrer hosts, `utm_source` values, hosting networks, reverse-DNS rules, vendor IP ranges and approved identifiers. The bundled defaults live in `packages/classifier/src/facts/defaults.ts`. Facts stored in the database are merged over them and apply without a release.

Manage them with the admin API (needs `ADMIN_API_KEY`):

```bash
curl -X POST https://analytics.example.com/api/v1/admin/known-facts \
  -H "Authorization: Bearer $ADMIN_API_KEY" -H "Content-Type: application/json" \
  -d '{"kind":"referrer","value":"chat.example-ai.com","data":{"type":"ai_answer","source":"example-ai"}}'
```

| Kind | Value | Data |
| :--- | :--- | :--- |
| `referrer` | hostname | `type` (`ai_answer`, `search`, `social`), `source` |
| `utm_source` | lowercase value | `type`, `source` |
| `hosting_asn` | AS number | `kind` (`cloud`, `hosting`, `vpn_proxy`), optional `org` |
| `rdns` | bot identifier, for example `Googlebot` | `actorFamily`, `suffixes` (for example `[".googlebot.com"]`) |
| `vendor_cidr` | CIDR range | `actorFamily` |
| `user_agent_token`, `ip_cidr`, `asn` | token, CIDR or AS number | `actorType`, `actorName`, optional `actorFamily` and `intent` |
| `in_app` | Android package (for example `com.example.reader`) or User-Agent token (3 to 60 characters, matched as a case-insensitive substring) | `match` (`package` or `ua_token`), `app` (name shown on the dashboard) |
| `signature_agent` | HTTPS origin of a Web Bot Auth signer (for example `https://agent.example.com`) | `actorType`, `actorName`, `actorFamily`, optional `intent`. The server then fetches `<origin>/.well-known/http-message-signatures-directory` to verify that agent's signatures |

Every fact is validated before it is stored. Ranges broader than IPv4 /8 or IPv6 /16 and User-Agent tokens shorter than 4 characters are refused. `PATCH` with `{ id, enabled }` turns a fact off; `DELETE ?id=` removes it.
