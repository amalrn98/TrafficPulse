# TrafficPulse Integration Examples

Runnable example integrations for each supported adapter.

## Next.js Edge Middleware

File: `examples/nextjs/middleware.ts`

Copy to `middleware.ts` in the root of your Next.js project:

```bash
cp examples/nextjs/middleware.ts <your-nextjs-project>/middleware.ts
```

Set environment variables:

```bash
export TRAFFICPULSE_SITE_ID="your-site-id"
export TRAFFICPULSE_API_KEY="tp_live_..."
export TRAFFICPULSE_API_HOST="https://analytics.yourcompany.com"
```

## Express.js

File: `examples/express/middleware.js`

This example requires Node.js >= 20.9.0, `express`, and `@trafficpulse/middleware`:

```bash
npm install express @trafficpulse/middleware
node examples/express/middleware.js
```

Note: `@trafficpulse/middleware@0.1.0` is not yet published to npm. Install it from this workspace when you run the example locally.

The Express adapter supports both CommonJS (`require`) and ES modules (`import`).

## Cloudflare Workers

File: `examples/cloudflare/worker.ts`

Install the Wrangler CLI and configure secrets before deployment:

```bash
npm install -g wrangler
wrangler secret put TRAFFICPULSE_SITE_ID
wrangler secret put TRAFFICPULSE_API_KEY
wrangler secret put TRAFFICPULSE_API_HOST
wrangler deploy
```

## Taxonomy Reference

All examples use the documented taxonomy fields. Do not use the legacy `category` field in new code:

| Field | Values |
|-------|--------|
| `actorType` | `human_browser`, `ai_crawler`, `ai_agent`, `search_crawler`, `automation_tool`, `unknown` |
| `verificationStatus` | `verified`, `claimed`, `inferred`, `unverified`, `unknown` |
| `activityType` | `page_view`, `content_fetch`, `api_query`, `unknown` |
| `confidence` | 0.00 to 1.00 (heuristic score unless a calibrated decision model sets the label) |

See the [Classification output section](../README.md#classification-output) for full descriptions.
