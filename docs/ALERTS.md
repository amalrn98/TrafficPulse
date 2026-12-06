# Alerts

TrafficPulse can post to a webhook when traffic crosses a rule you set (DEC-044). Off until an admin creates a rule and one server process runs `ALERT_WORKER=true`.

## Rules

Create rules with the admin API (admin role):

```bash
curl -X POST https://dash.example/api/v1/admin/alerts \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"AI agent spike","siteId":"<site id>","kind":"spike","filter":{"actorType":"ai_agent"},
       "windowMin":60,"threshold":3,"minEvents":20,"url":"https://hooks.slack.com/services/...","format":"slack"}'
```

| Field | Default | Meaning |
|---|---|---|
| `kind` | required | `count`: matching events in the window are at least `threshold`. `share`: matching events divided by all events are at least `threshold` (0 to 1), once the window has `minEvents` events. `spike`: matching events are at least `threshold` times the average of the 24 windows before, and at least `minEvents`. |
| `filter` | `{}` (all events) | Any of `actorType`, `trafficCategory`, `verificationStatus`, `signatureStatus`, `vendorId`, `agentMode`, `networkType`, each one value. For example `{"signatureStatus":"invalid"}` for failed Web Bot Auth signatures. |
| `siteId` | `null` (all sites) | One site, or every site together. |
| `windowMin` | `60` | Window length in minutes, 5 to 1440. |
| `minEvents` | `20` | Floor for `share` and `spike`, so a quiet site does not alert on 2 events. |
| `cooldownMin` | `60` | After a firing message, the rule does not send another firing message for this long. |
| `url`, `format` | required, `json` | Webhook URL and body format: `json` (below) or `slack` (`{"text": ...}`, also accepted by Mattermost, Rocket.Chat and Discord's `/slack` endpoint). |

`GET /api/v1/admin/alerts` lists rules with their state, last value and last error. `PATCH ?id=` changes a rule, `DELETE ?id=` removes it, and `POST /api/v1/admin/alerts/test?id=` sends a test message with the current value. The API never returns the webhook URL, only its origin, because Slack and similar URLs hold their secret in the path.

## When messages are sent

The worker checks every enabled rule every `ALERT_INTERVAL_SEC` seconds (default 60). A rule sends `firing` when it starts firing (if the cooldown has passed) and `resolved` when it stops. It does not repeat while it keeps firing. A failed delivery is recorded in `lastError` and retried on the next check. Run the worker in one process only; each process with `ALERT_WORKER=true` sends its own messages.

## JSON body

```json
{
  "type": "trafficpulse.alert",
  "status": "firing",
  "rule": { "id": "...", "name": "AI agent spike", "kind": "spike", "windowMin": 60, "threshold": 3, "filter": { "actorType": "ai_agent" } },
  "site": { "id": "...", "domain": "example.com" },
  "value": 4.2,
  "count": 84,
  "baseline": 20,
  "at": "2026-12-06T12:00:00.000Z"
}
```

`value` is the count, the share or the ratio to the baseline, depending on the kind (null for a spike over an empty baseline). Messages hold counts only: no IP, User-Agent, path or other visitor data.

With `ALERT_WEBHOOK_SECRET` set, JSON messages carry `X-TrafficPulse-Signature: t=<unix time>,v1=<hex>`, where `v1` is HMAC-SHA256 of `<t>.<body>` with the secret. Check it and reject old `t` values to stop replays.

## Destination checks

A webhook URL must use https in production (`ALERT_ALLOW_HTTP=true` to allow http) and must not contain credentials. Loopback, private, link-local and carrier-grade NAT addresses, `localhost`, `.local` and `.internal` hosts are refused unless `ALERT_ALLOW_PRIVATE=true`. The check runs when the rule is saved and again before every send, and redirects are not followed. A host name that resolves to a private address is not caught (see the ROADMAP follow-up); only admins can create rules.
