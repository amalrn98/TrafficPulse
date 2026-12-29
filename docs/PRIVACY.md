# TrafficPulse Privacy Documentation

This document describes exactly what the TrafficPulse tracker collects, what is stored,
how data is protected, retention policies, and legal considerations.

## What the Tracker Collects

### Always Collected (no opt-in required)

These signals are necessary for the core classification function:

| Signal | Description | Storage |
|--------|-------------|--------|
| User-Agent | HTTP request header | Stored per event |
| Request path | URL path (not query string by default) | Stored per event |
| HTTP method | GET, POST, etc. | Stored per event |
| Timestamp | UTC ISO-8601 | Stored per event |
| IP address (masked) | See IP masking section below | Last octet zeroed |
| Webdriver flag | navigator.webdriver boolean | Stored in clientHints |
| hasChromeObject | Presence of window.chrome | Stored in clientHints |
| hasPlugins | Presence of navigator.plugins | Stored in clientHints |
| screenConsistency | screen.width > 0 check | Stored in clientHints |
| navigatorConsistency | Boolean: the `navigator` object has no own properties and its `webdriver`, `languages` and `plugins` getters are native. No navigator value is sent | Stored in clientHints |
| languagesPresent | Boolean: `navigator.languages` is not empty. The languages themselves are not sent | Stored in clientHints |
| windowConsistency | Boolean: outer window width and height are above 0 | Stored in clientHints |
| engine | `gecko`, `blink` or `webkit`, found by testing for features only that engine has. Compared with the engine the User-Agent names (DEC-046) | Stored in clientHints |
| jsTimingMs | Milliseconds a fixed 20,000-step loop took. Recorded only, not used in classification | Stored in clientHints |
| Viewport dimensions | window.innerWidth / innerHeight | Stored in clientHints |
| Edge fingerprints (server-side integrations with a CDN connector only) | JA4 and JA3 TLS fingerprints, HTTP/2 fingerprint, TLS version, ALPN and the CDN name. They describe the visitor's TLS client software, not the person, but a rare fingerprint can single out a device, so treat them as a client fingerprint. Not sent by the browser sensor. Pruned with the event | Stored per event (six columns) |
| Interaction count | Count of keydown, mousemove, scroll events (not content) | Stored in clientHints |
| Dwell time | Time from page load to event dispatch (ms) | Stored in clientHints |

### Opt-In Only (requires `data-enable-behavior="true"`)

These signals are not collected unless explicitly enabled. They are considered
fingerprint-like under GDPR/ePrivacy Directive and require a legal basis (typically consent):

| Signal | Description | Why Opt-In |
|--------|-------------|------------|
| Mouse entropy | Shannon entropy of mouse movement directions (0 to 3.0) | Behavioural fingerprint. Requires consent under ePrivacy |
| Scroll entropy | Whether any scrolling occurred (0 or 1) | Behavioural indicator |
| WebGL renderer | GPU renderer string from WEBGL_debug_renderer_info | Device fingerprint that can identify hardware |
| Pointer path straightness | Net distance divided by path length over the first 20 mouse samples (0 to 1). Needs 5 samples. Touch input is ignored. No coordinates are sent. Recorded, not scored | Behavioural indicator |
| Pointer speed variation | Coefficient of variation of the speed between those samples. No coordinates or times are sent | Behavioural indicator |
| Click without pointer path | Boolean: a pointer click happened before 2 pointer moves | Behavioural indicator |

### Never Collected

Code and server-side validation prohibit these fields:

- Raw keystrokes, key characters, or key combinations.
- Form field values or input contents.
- Cookie values.
- localStorage or sessionStorage contents (except the opt-out flag).
- Full URL with query strings and hash fragments.
- Precise mouse coordinates (the tracker computes directional vectors only and discards raw coordinates).

## IP Address Masking

The server masks IP addresses before storage to minimise personal data retention:

| IP Type | Mask Applied | Example |
|---------|-------------|--------|
| IPv4 | Last octet zeroed | 192.168.1.123 -> 192.168.1.0 |
| IPv6 | Truncated to /64 boundary | 2001:db8:1:2::abcd -> 2001:db8:1:2:: |

The database stores the masked IP only. The server uses the original IP only for CIDR checks during the request.

## Sessions

The server groups events into sessions without cookies or client-side identifiers. The session key is a SHA-256 hash of the site ID, masked IP, and User-Agent. Raw IPs never enter the key. A session ends after 30 minutes without an event. Sessions hold only derived data (label, scores, evidence codes, and revision history). Retention pruning and site deletion remove sessions with their events.

## Data Retention

Default retention is 90 days. The retention job deletes events older than `RETENTION_DAYS`.

To delete all events for one site:
```bash
# Via the admin API (requires ADMIN_API_KEY)
curl -X DELETE "https://your-instance.com/api/v1/analytics?siteId={siteId}" \
  -H "Authorization: Bearer $ADMIN_API_KEY"
```

## Opt-Out Mechanisms

TrafficPulse supports these opt-out controls:

1. **Do Not Track (DNT)**: If `navigator.doNotTrack === '1'`, the tracker sends no events.
   DNT respect is on by default. Disable it with `data-respect-dnt="false"`.

2. **Global Privacy Control (GPC)**: If `navigator.globalPrivacyControl === true`, the tracker sends no events.
   GPC matters under the California Consumer Privacy Act (CCPA) and similar laws.

3. **Explicit opt-out**: `window.TrafficPulse.optOut()` sets `trafficpulse_opt_out=1` in localStorage.
   Tracking stays off until `optIn()` runs.

4. **Server-side only mode**: Omit the `<script>` tag and set `REQUIRE_API_KEY=true` on the server.
   All events then come only from server-side middleware.

When a visitor opts out, the tracker sends no network requests to the ingestion endpoint.

## Legal Considerations

> [!WARNING]
> TrafficPulse is infrastructure software. Legal compliance is the responsibility of the operator. This section is informational, not legal advice.

### GDPR (European Union)

- **Core traffic analytics** (User-Agent, masked IP, path): Often fits **legitimate interest** (GDPR Art. 6(1)(f)) for security and fraud prevention, if you document a legitimate interest assessment (LIA).

- **Behavioural signals** (mouse entropy, scroll, pointer path shape, click check, WebGL): These are fingerprint-like signals and usually need **explicit consent** (GDPR Art. 6(1)(a)) under the ePrivacy Directive. They are opt-in by default.

- **Data retention**: Set `RETENTION_DAYS` to match your retention policy. Document the basis in your privacy notice.

- **Data subject rights**: Use the deletion API to handle erasure requests. Because the database masks IPs and stores no user identifiers, you cannot usually match events to a person.

### CCPA (California, USA)

- Honour Global Privacy Control (GPC) signals. TrafficPulse does this by default.
- TrafficPulse does not sell personal information as defined by CCPA.

### ePrivacy Directive

- Behavioural signals (opt-in) usually need prior consent where the Directive applies (EU/EEA).
- DNT and GPC controls enforce visitor opt-out in the browser.

## Outbound Requests for Signed Agents

To verify a signed agent request (Web Bot Auth), the ingestion server fetches the agent's public key directory, for example `https://chatgpt.com/.well-known/http-message-signatures-directory`. Only origins in the known facts are fetched, never an address taken from a visitor's request. The fetch sends no visitor data: no IP, path, User-Agent or site name. Set `WEB_BOT_AUTH_ENABLED=false` to turn this off.

## Decision-Model Evaluation (Harness Only)

The decision-model pilot uses synthetic traffic from the agent test harness. If you run the optional runner against a hosted model, those synthetic rows go to that provider (the Gemini free tier lets Google use them). No visitor data is involved. The runner refuses the review-queue export and any row that is not the harness schema. Real visitor data is never sent to a third party without opt-in.

## Decision Model in the Server

The decision model is off by default (DEC-039). The `tree` backend runs inside the server and sends nothing anywhere. The `systemone` and `gemini` backends send, for each request that evidence scoring decided, the User-Agent, the visitor headers without Host, Referer, Cookie or Authorization, the browser-sensor flags and the classifier's evidence ids. They never send the IP address, path or host. A backend that is not on localhost is refused unless `DECISION_MODEL_SEND_VISITOR_DATA=true`, because that data belongs to your visitors. Do not use the Gemini free tier for real traffic: Google may use free-tier requests. Each event stores the model's name and its probabilities.

## Review Queue

Review items keep up to 5 sample requests each: time, path, method, User-Agent, label, evidence and network type. They store no IP address. Items that are still collecting or pending are deleted with events under the retention policy. Approved and rejected items are kept after retention, because approved items are the labelled examples used for training. Deleting a site's events also deletes its review items. Exports (`/api/v1/admin/review/export`) contain approved items only and stay on the instance unless an admin moves them.

## Queue Mode and the Analytics Copy

With `INGEST_MODE=queue`, an accepted event waits in Redis before it is processed, and the waiting job holds the visitor's unmasked IP address (the network checks need it), the User-Agent and the allowlisted visitor headers (accept, client hints, fetch metadata, signature headers and so on. Never cookies or Authorization). The address is masked before anything is stored in the database. The queue is off by default. Turning it on is an owner decision (DEC-036). Use `rediss://`, a password, and no disk persistence if you do not want raw addresses to reach disk. Jobs are deleted after processing, and the dead-letter stream holds no IP, headers or User-Agent.

With `CLICKHOUSE_URL`, a copy of each event goes to ClickHouse with the masked IP, no User-Agent, referer, headers or evidence. Its table expires rows after `RETENTION_DAYS`. Deleting a site's data also deletes its rows there.

## Warehouse Exports

Exports (DEC-043, [EXPORTS.md](EXPORTS.md)) contain the masked IP, the User-Agent, the path without its query string and the classification. They leave out the referer, raw client hints and headers, and per-class scores. The download needs the analyst role and is written to the audit log. The hourly upload goes only to the bucket the operator configures. Files there are outside TrafficPulse's retention and deletion, so give the bucket a lifecycle rule that matches `RETENTION_DAYS` and delete a site's prefix when you delete the site's data.

## Alerts

Alert messages (DEC-044, [ALERTS.md](ALERTS.md)) contain the rule, the site domain and counts. They contain no IP address, User-Agent, path or other visitor data, so they can go to a chat tool without the visitor-data opt-in that a hosted model needs.

## What TrafficPulse Does NOT Do

- Does not set cookies.
- Does not use cross-site tracking mechanisms.
- Does not share data with third parties.
- Does not perform user identification or profiling.
- Does not collect raw input data.
- Does not claim to prove downstream AI training use of content.
