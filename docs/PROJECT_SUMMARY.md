# Project summary

Closing summary of TrafficPulse, written on 7 December 2026 when active development stopped. It covers what was built, what was measured, what is still open, and how to pick the work up again. The README describes how to use the product. This page describes the state of the project.

## What TrafficPulse is

A self-hosted analytics service that reports how much of a site's traffic comes from AI crawlers, AI agents acting for a user, scripts, people sent by AI answers, and ordinary visitors. A site sends requests through a browser script, a server middleware or a CDN worker. The server classifies each request and each visit, and a dashboard shows the mix. It measures this traffic. It does not block it.

## State at close

| Item | State |
| :--- | :--- |
| Version | 0.1.0, not released. No `v*.*.*` tag has been pushed. The first release tag is an owner decision. |
| Classifier | 3.6.0-evidence |
| Packages | `@trafficpulse/classifier`, `tracker`, `middleware`, `harness`, and the `dashboard` app |
| Code | About 19,070 lines of TypeScript/TSX outside tests and builds |
| Decisions recorded | 46 (DEC-001 to DEC-046 in [DECISIONS.md](DECISIONS.md)) |
| Tests | Classifier 144, middleware 15, tracker 11, harness 41 (40 pass, 1 skipped without Playwright), dashboard 114 (including `audit-fixes.test.mjs`). CI runs these with SQLite, PostgreSQL 16, Redis 7, CodeQL, and Trivy. |
| Test deployment | The Render test services are suspended. The free Postgres instance expires on 5 January 2027. The free Key Value instance has no cost. |

## What was built

**Classifier** (`packages/classifier`), four layers:

1. Fast path: verified identities and known facts. Uses vendor IP ranges, reverse DNS, signed agent requests (Web Bot Auth), and a registry of 19 AI vendors with five modes each (training crawl, search index, user fetch, browser agent, link click).
2. Evidence scoring: weighted evidence from headers, network, User-Agent, browser sensor, and edge TLS fingerprint, combined with softmax over five classes. A label needs a score of at least 0.60 and a lead of at least 0.15. Otherwise the result is `unknown`.
3. Session judgment: the requests of one visitor over time get a session label that updates as requests arrive. Evidence includes robots.txt, regular timing, missing JavaScript on a sensor site, interaction across pages, and (since 3.6.0) a hosted page view whose sensor beacon never arrived.
4. Decision model: an optional second opinion (gradient-boosted trees in process, a server behind `/v1/systemone`, or the Gemini Decisions API). Off by default, and in shadow mode when on.

**Browser sensor** (`packages/tracker`, built into `apps/dashboard/public/trafficpulse.js`, 3,555 bytes gzipped): sends one beacon per page view with boolean environment checks. Behaviour signals are opt-in.

**Integrations**: Express and Next.js middleware, a Cloudflare Worker, and connectors for Cloudflare, Fastly, and Akamai edge fingerprints.

**Dashboard** (`apps/dashboard`, Next.js 16 with React 19, Tailwind CSS 4, and Prisma 7 on SQLite or Postgres): ingestion API, classification pipeline, sessions, review queue for unknown traffic, live updates, roles and site-scoped tokens with SSO, audit log, warehouse exports to S3-compatible storage, webhook and Slack alerts, optional Redis Streams queue, and optional ClickHouse copy.

**Agent test harness** (`packages/harness`): replays 148 cells (13 vendors, 5 modes, 5 platforms and controls) against a test site with the real middleware and sensor. It reports accuracy per integration tier and runs the decision-model comparisons.

## What was measured

Every figure here is from test traffic. None is from a production site.

| Measurement | Result | Source |
| :--- | :--- | :--- |
| Simulated traffic, Tiers 1 + 2 | 73.6% correct over 740 events. People 100% (clean profiles), AI agents in a real browser 20.5% | [ACCURACY.md](ACCURACY.md), synthetic |
| Decision models on harness data | Gemini 65.0%, evidence scoring 66.5%. No model is the default | [DECISION_MODELS.md](DECISION_MODELS.md) |
| Real agents, run 1 | 39 visits, mostly remote-desktop sessions, labels unconfirmed. No accuracy figure | [REAL_AGENT_RUNS.md](REAL_AGENT_RUNS.md) |
| Real agents, run 2 | 36 confirmed visits from two tools. Evidence scoring caught 24 of 24 automated browsers that ran the page script and 0 of 12 no-script fetches. Gemini caught 13: the 6 residential-proxy scrapes, and missed AWS | [REAL_AGENT_RUNS.md](REAL_AGENT_RUNS.md) |
| Run 2 follow-up (3.6.0) | On a synthetic replay of the TinyFish fetch pattern, the session becomes `automation_tool` (0.73) 30 seconds after the page view. Not measured on real traffic | DEC-046 |

## What works and what does not

Works on the test traffic:

- Declared crawlers and agents, and agents on vendor IP ranges, through the fast path.
- Automated Chromium browsers that run the page script, on data centre and residential networks.
- Script clients (curl, Python, Go, Node) and hosting networks.
- Since 3.6.0: no-script fetches with a browser User-Agent from hosting networks on a site that has the sensor, and a Chromium driver that sends a Firefox or Safari User-Agent.

Does not work yet:

- An agent in a real browser on a home connection that hides the automation flags looks like a person.
- No-script fetches through residential proxies look like people to evidence scoring. Only the decision model, in shadow mode, flags them.
- Firefox's own automation (Marionette, Playwright's Juggler) has no check.
- Rotating residential proxies are not linked into one visitor.
- Nothing has been measured on real human traffic, so false-alarm rates are unknown.

## Open owner decisions

These were left as they are on purpose. Each needs the owner, and most need real traffic first.

| Decision | Where |
| :--- | :--- |
| Whether raw visitor IPs may sit in Redis in queue mode | DEC-036 |
| Whether request data may go to a hosted model, and which model is the default | DEC-022, DEC-039 |
| Turning on calibrated confidence (`DECISION_MODEL_CONFIDENCE=model`) | DEC-040 |
| Which identity provider, warehouse and alert destination the first deployment uses | DEC-042, DEC-043, DEC-044 |
| Whether a claim from another list of the same vendor family stays `verified` | DEC-028 |
| When to tag the first release, `v0.1.0` | ROADMAP.md |

The 0.60 label threshold and 0.15 margin have not changed since DEC-007. Changing them, or any existing weight, also needs the owner.

## If the project resumes

In order of value:

1. **Put it on a real site.** Every open question above waits on real labelled traffic: the share of people who block the sensor script, the decision model's false alarms on people, and accuracy on real visitors.
2. **Measure people.** Have several people visit a test site from home and phone networks, with and without content blockers. This gives the baseline that the no-beacon check and the narrow decision-model scope need before they apply to home networks.
3. **Sample Firefox automation.** Run Selenium with geckodriver and Playwright Firefox against the test site, and add checks for whatever separates them from a person's Firefox.
4. **Test the untested providers.** Real CDN connectors, S3 and warehouse loads, Slack, an identity provider, ClickHouse, and the queue under load.
5. **Release.** Tag `v0.1.0` when the owner decides, which publishes the packages through the release workflow.

ROADMAP.md lists every remaining item, including the smaller follow-ups for alerts, exports, access and calibration.

## How to pick it up

```bash
npm ci
npm run build --workspace=@trafficpulse/classifier --workspace=@trafficpulse/tracker --workspace=@trafficpulse/middleware --workspace=@trafficpulse/harness
npm test --workspace=@trafficpulse/classifier --workspace=@trafficpulse/tracker --workspace=@trafficpulse/middleware --workspace=@trafficpulse/harness
```

The dashboard tests need a database. With SQLite, from `apps/dashboard`:

```bash
DATABASE_URL=file:./dev.db NODE_ENV=test npx prisma db push
DATABASE_URL=file:./dev.db NODE_ENV=test npm test
```

Where to start reading: README.md for the product, [ARCHITECTURE.md](ARCHITECTURE.md) for the code, [DECISIONS.md](DECISIONS.md) for why things are the way they are, and [REAL_AGENT_RUNS.md](REAL_AGENT_RUNS.md) for how to run real agents against a test deployment.
