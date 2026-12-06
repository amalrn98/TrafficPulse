# Agent Test Harness

The harness (`packages/harness`, not published) produces labeled traffic for the vendor x mode x platform matrix described in the README section "How AI traffic reaches a site". It records what each integration tier sees and stores every event with its true label, in a JSONL format the decision-model pilot and the evaluation read.

## How it works

1. **The matrix.** `src/vendors.ts` describes how each AI vendor reaches a site, per mode: training crawl, search index crawl, fetch for a user's question, agent driving a browser, and a person clicking a link in the AI app. `src/matrix.ts` expands it into cells, one per vendor x mode x platform (x in-app variant), and adds control cells: search crawlers, people visiting directly or from search and social, and scripts. A mode a vendor has no profile for is listed as a gap with the reason, so the report shows it instead of leaving it out.
2. **The test site.** `src/site.ts` is a small web server with both tiers installed: the real Express middleware from `@trafficpulse/middleware` (tier 2) and the real browser sensor `trafficpulse.js` (tier 1). Both post to the site's own `/api/v1/events`, which records the payloads exactly as the ingestion API would receive them. Tier 3 (CDN connectors) does not exist yet.
3. **The label is in the URL.** Every page is `/h/<runId>/<cellId>/<visitId>/`. The entry URL without a visit id redirects to a fresh one. So a real agent that is given a cell's URL produces a labeled visit with no other setup.
4. **Drivers** send traffic for each cell:
   - `simulated` (default): replays the cell's profile with plain HTTP requests that carry exactly the profile's headers, and, for clients that run JavaScript, posts the sensor payload the profile describes.
   - `browser`: drives a real Chromium through Playwright with the cell's User-Agent, language, referrer and `X-Requested-With`. The real sensor runs. Client hints and fetch metadata are what Chromium really sends.
   - `serve`: runs the site for real agents and crawlers and records whatever visits the cell URLs.
5. **Records.** Each visit becomes one record with the label, the payload each tier sent, and the classifier's answer for each tier alone and for both together.

## Provenance

Every record says where its traffic came from. Only `real_agent` records show what vendors really send.

| Provenance | Traffic | Network facts |
| :--- | :--- | :--- |
| `simulated` | Profile replayed with plain HTTP; sensor payload built from the profile | Synthetic |
| `driven_browser` | Real Chromium driven by Playwright with the profile; real sensor | Synthetic |
| `real_agent` | A real agent or crawler opened the cell URL | Real lookups (ASN table, reverse DNS); the address itself is not stored |

Real-agent runs can be served from a temporary Render service; `serve` has `--forwarded-hops` and `--records-endpoint` for it (DEC-030, [REAL_AGENT_RUNS.md](REAL_AGENT_RUNS.md)).

Synthetic network facts: the harness cannot send traffic from a vendor's network, so it assigns an address and the lookups the ingestion server would have produced. Cells marked `vendor_published` get an address inside the vendor's bundled range, so vendor-range verification really runs. A cell names the published list it uses (`rangeList`, for example OAI-SearchBot or ChatGPT-User) and gets an address from a range only that list contains, where one exists (DEC-028). Other addresses come from the documentation blocks 203.0.113.0/24 (datacenter) and 198.51.100.0/24 (residential), so a synthetic record cannot be mistaken for a real visitor.

The browser driver does not drive cells whose true label is a person, unless `--browser-human-cells` is given. A scripted browser is not a person, and labeling it human would teach the decision model the wrong thing. Those cells use the simulated driver.

Each profile also has a `basis`: `documented` (the vendor publishes it), `observed` (confirmed by a `real_agent` run) or `assumed` (our best description until a real run confirms or corrects it). Update a profile to `observed` once a real run matches it, and correct it when a run does not.

## Running it

Build first (`npm run build` at the root), then from `packages/harness`:

```bash
npm run harness -- matrix
```

```bash
npm run harness -- run --repeat 3 --report data/harness/report.md
```

```bash
npm run harness -- run --driver browser --mode browser_agent,script
```

```bash
npm run harness -- report data/harness/<runId>.jsonl --out data/harness/report.md
```

Accuracy per integration tier (published in [ACCURACY.md](ACCURACY.md), DEC-041):

```bash
npm run harness -- accuracy data/harness/<runId>.jsonl [more.jsonl ...] --out ../../docs/ACCURACY.md --json data/harness/accuracy.json
```

Filters: `--vendor openai,anthropic` (`none` selects the controls), `--mode`, `--platform`. Output defaults to `data/harness/<runId>.jsonl`, which is ignored by git.

To send the middleware payloads through a running TrafficPulse server as well (for example the production-build smoke test), add `--forward-url http://localhost:3123 --forward-site-id <siteId> --forward-api-key <key>`. Use a dedicated test site: the events are test traffic. The server does its own enrichment, so without an ASN table its network evidence differs from the harness record.

### Stealth-patched browser (DEC-032)

```bash
npm run harness -- run --driver browser --browser-stealth --out data/harness/stealth.jsonl
```

Drives the same Chromium with the patches a stealth kit applies, for cells that are not people (a person does not patch their browser). Rows keep provenance `driven_browser` and carry `browser: { variant: 'stealth', patches, chromium, headless }`; plain driven rows carry `variant: 'plain'`. The report counts them as `driven_browser+stealth`, and the pilot rows carry `browserVariant` so scoring can split them. Keep stealth rows out of accuracy figures for the plain set. `--stealth-patches a,b` applies only some of the patches (`webdriver`, `chrome_object`, `plugins`, `languages`, `window_metrics`, `webgl_renderer`, `client_hints`, `native_tostring`). The patch script is in `src/drivers/stealth.ts`; it uses no stealth package.

### Real agents

```bash
npm run harness -- serve --port 8787 --public-url https://<your-tunnel-or-test-domain>
```

The command prints one URL per cell. Give each agent the URL of its own cell: ask a ChatGPT agent to open the `openai.browser_agent.linux` URL, open the `openai.app_link_click.ios.ios_webview` URL from a link in the ChatGPT iOS app, point a crawler at a training-crawl URL, and so on. Records are written with provenance `real_agent`.

- Step-by-step runs, with the cells to use for each agent, are in [REAL_AGENT_RUNS.md](REAL_AGENT_RUNS.md). `serve` writes the grouped links to a local file (not served), checks Web Bot Auth signatures on the visitor's request, and `harness inspect <dataset>` prints each record with its evidence, sensor fields and check flags.
- Behind a tunnel or proxy you run, add `--trust-forwarded-for`, otherwise every visit has the proxy's address.
- Add `--asn-db data/asn/ip2asn-combined.tsv.gz` for network type. Without it, network type is `unknown`.
- Reverse DNS is checked for declared crawlers that support it; `--no-rdns` skips it.
- Real addresses are used for the lookups and then dropped. Records keep the network facts, never the address.

## Dataset format

One JSON object per line, `schema: "trafficpulse.harness.event/1"`:

| Field | Content |
| :--- | :--- |
| `runId`, `cellId`, `visitId`, `recordedAt` | Identifiers |
| `provenance` | `simulated`, `driven_browser` or `real_agent` |
| `label` | True label: `vendor`, `family`, `mode`, `platform`, `actorType`, `referralType`, `referralSource`, `inApp` (app and how the link opened), `agentHost` (cloud or local), `runsJs`, `basis`, `sourceUrl` |
| `network` | `networkType`, `asn`, `rdns`, `ipSynthetic`, and `ip` only when synthetic |
| `tiers.middleware` | The middleware's payload (User-Agent, forwarded visitor headers, referrer, `utmSource`), or `null` |
| `tiers.browser_sensor` | The sensor's payload (client signals) and the beacon's own browser headers, or `null` when no JavaScript ran |
| `predictions.middleware`, `.browser_sensor`, `.combined` | The classifier's answer for each tier alone and both together: actor type and name, family, agent mode (declared agents), verification, confidence, deciding layer, per-class scores, reason codes, evidence, referral type and source |
| `classifierVersion` | Classifier version that produced the predictions |

Since classifier 3.2.0 the harness has `search_index` cells (OAI-SearchBot, Claude-SearchBot, PerplexityBot, Meta-WebIndexer). A test checks that the harness only produces traffic for modes the classifier's vendor registry ([VENDORS.md](VENDORS.md)) lists; the profiles themselves stay separate from the registry (DEC-011).

The decision-model pilot uses `label` as the target and `tiers` plus `network` as input, and reports results separately per provenance. Treat `simulated` and `driven_browser` results as checks of the pipeline, not as accuracy on real traffic. `npm run harness -- pilot-export <datasets...>` turns the records into the feature table the pilot reads (`data/pilot/rows.jsonl`, ignored by git). See [DECISION_MODELS.md](DECISION_MODELS.md#pilot-results-phase-2).

## What the first runs show

Simulated run of all 102 cells with classifier 3.0.0-evidence (`npm run harness -- run`):

| Mode | Middleware correct | Sensor seen | Both correct | Referral correct |
| :--- | ---: | ---: | ---: | ---: |
| Training crawl | 100% | 0% | - | - |
| Fetch for a user | 100% | 0% | - | - |
| Browser agent | 0% | 100% | 0% | - |
| Link click from an AI app | 98% | 100% | 100% | 79% |
| Search crawl | 100% | 0% | - | - |
| Human visit | 100% | 100% | 100% | 100% |
| Script | 100% | 25% | 100% | - |

These are the profiles as we describe them, not real traffic. What they point to:

- **Non-JS modes are invisible to the sensor.** Training crawls and user fetches are seen only by the middleware, as expected.
- **Browser agents are not recognized.** Agents in the person's own browser (Claude in Chrome, Comet, Copilot in Edge) are labeled human. Cloud agents are labeled `automation_tool` or `unknown`. Session judgment, signed-request verification (ChatGPT agent signs its requests) and more sensor checks (Phase 2 items 4, 5 and 8) are built, but none has been measured on real agents, and the sensor checks cannot separate an agent that runs in the person's own browser from the person. Real-agent runs are the next step (see [REAL_AGENT_RUNS.md](REAL_AGENT_RUNS.md)).
- **iOS in-app WebView is not recognized as a browser** by the middleware (no `Safari/` token), so it is `unknown`. Fixed in classifier 3.1.0 (see below).
- **Missing referral facts:** `android-app://com.google.android.apps.bard` and `doubao.com` are not known AI referrers. Vendor coverage (Phase 2 item 3) adds them.
- **In-app links without a referrer or `utm_source`** (Perplexity in a WebView, Le Chat and Perplexity on iOS) look like direct visits. The Android WebView sends the app package in `X-Requested-With`, which classifier 3.1.0 uses; iOS has no such marker.
- **Headless Chromium names itself in client hints.** With the browser driver, `sec-ch-ua` contains `"HeadlessChrome"` even when the User-Agent is overridden, and its version can differ from the version in the User-Agent. Classifier 3.1.0 checks both: a `HeadlessChrome` brand and a version mismatch are now evidence.

### After client environment detection (classifier 3.1.0-evidence)

Same simulated run after Phase 2 item 2:

| Mode | Middleware correct | Referral correct |
| :--- | ---: | ---: |
| Link click from an AI app | 100% (was 98%) | 81% (was 79%) |

| Opened in | Events | Platform right | In-app right | App named |
| :--- | ---: | ---: | ---: | ---: |
| Android WebView | 2 | 100% | 100% | 2 of 2 |
| Android Custom Tab | 6 | 100% | 100% | - |
| Default browser | 58 | 100% | 100% | - |
| iOS SFSafariViewController | 6 | 100% | 100% | - |
| iOS WebView | 1 | 100% | 100% | 0 of 1 |

- The iOS WebView is now a human visit. The app cannot be named, because iOS sends no package and the profile adds no app token.
- Perplexity in an Android WebView is now attributed from `X-Requested-With`.
- Remaining referral misses: Gemini (`android-app://` referrer) and Doubao lack known facts (item 3, fixed below). Custom Tabs and Safari view controllers that send neither a referrer nor `utm_source` cannot be attributed by any tier; they open in the real browser engine and look like a direct visit.

### After vendor coverage (classifier 3.2.0-evidence)

The matrix now has 106 cells: four `search_index` cells were added (OpenAI, Anthropic, Perplexity, Meta). All four are labeled `ai_agent` by the middleware, with `agentMode` `search_index`. Referral accuracy for link clicks went from 81% to 91%: Doubao and Gemini's `android-app://` referrer are now known. The five remaining misses are Custom Tab and Safari view controller clicks that send neither a referrer nor `utm_source`.

### Shortcut-removing control cells (DEC-018)

The matrix had 143 cells when DEC-018 was written (it has 148 now, see the next section). 37 control cells (vendor `none`, basis `assumed`) remove label shortcuts the decision-model pilot found: agents in the person's own browser that arrive from a search result, a social post or an AI answer (`agent.browser_agent.<platform>.ref_<search|social|ai>`), agents that move the pointer by script (`.scripted`), cloud agents on Windows and macOS (`.cloud`), and people on a default install with behavior signals off (`human.human_visit.<platform>.<referrer>_default`). With behavior off the sensor sends no WebGL renderer, mouse entropy or scroll entropy and counts no interaction, whoever the visitor is.


### Sensor checks (Phase 2 item 8)

Serves README question 2 (agents versus people) and question 4 (share that cannot be classified with confidence). Decision: DEC-021. The simulated set (715 events) is deterministic, so the same payloads were scored twice, with the new fields hidden from the classifier (`HARNESS_WITHOUT_NEW_SENSOR_CHECKS=1`) and with them. The driven set (76 events) was run twice in a real browser, once per setting, so its payloads are the same cells but not the same events. Evidence scoring, combined view:

| Measure | Before | After |
| :--- | ---: | ---: |
| Accuracy | 64.9% | 64.9% |
| Agent events called human | 60.9% | 50.4% |
| Events left `unknown` | 1.5% | 5.2% |
| Human visits and app link clicks correct | 100% | 100% |
| Accuracy, simulated | 72.1% | 72.1% |
| Accuracy, driven | 0.0% | 0.0% |
| Accuracy, mode `browser_agent` | 0.0% | 0.0% |
| Accuracy, modes `human_visit` and `app_link_click` | 100% | 100% |

By cell group (combined view, label from the classifier):

| Group | Provenance | Events | Before | After |
| :--- | :--- | ---: | :--- | :--- |
| Scripted pointer (`.scripted`) | simulated | 25 | human_browser | unknown |
| Scripted pointer (`.scripted`) | driven | 10 | automation_tool | automation_tool |
| Own-browser agents (`.ref_ai`, `.ref_search`, `.ref_social`) | simulated | 75 | human_browser | human_browser |
| Own-browser agents | driven | 30 | automation_tool | automation_tool |
| Cloud agents (`.cloud`) | simulated | 10 | unknown | unknown |
| Vendor browser agents | simulated | 60 | 45 human, 15 automation | 45 human, 15 automation |
| Vendor browser agents | driven | 24 | automation_tool | automation_tool |

What this shows, and what it does not:

- Accuracy does not move. The only change is that simulated scripted-pointer agents are no longer called human. They are `unknown`, so they still count as wrong, but the classifier no longer says something false with confidence.
- The environment checks changed nothing. A plain headless Chromium driven by Playwright reports `navigatorConsistency`, `languagesPresent` and `windowConsistency` as true, so they only matter for stealth-patched or unusual headless browsers, which the matrix does not contain yet. They are covered by unit tests, not by harness traffic.
- Agents in the person's own browser are unchanged and cannot be changed by any environment check, since they run on the person's hardware. With behavior off (the default) the pointer checks do not run either.
- The simulated pointer-shape values for scripted agents (speed variation 0.06 to 0.11) and for people (0.45 to 0.85) are assumed, written by the harness, so the scripted-pointer result is an upper bound and shows only that the code path works. Only speed variation is scored. Path straightness is recorded without weight, because a person's first aimed movement is often nearly straight.
- The driven scripted cells move a real pointer through Chromium in two straight segments with Playwright. The sensor measured straightness 0.64 (not straight, because of the turn) and speed variation 0.11 to 0.16. `pointer_path_scripted` fired on 8 of 10 events. The other 2 had speed variation 0.153, just above the 0.15 limit, and `human_interaction_biometrics_detected` fired for them. This is a threshold on one script, not a measured boundary, and it was not tuned. Driven agents are `automation_tool` either way because `webdriver` is set.
- Checked by hand in real Chromium (Playwright, not part of the dataset): a mobile tap does not set `clickWithoutPointer`; a desktop click with no earlier pointer move sets it; a click after a real path does not; a page that redefines `navigator.webdriver` with `defineProperty` fails `navigatorConsistency`; an ordinary page passes all three environment checks.
- False positives not measured: privacy extensions and User-Agent switcher extensions that patch `navigator` (they add own properties), desktop Chrome with the built-in PDF viewer turned off (it may report no plugins; to check), Android Chrome in desktop mode when no client hints arrive (it sends a Linux desktop UA and has no plugins; when the hints say Android the plugin check is skipped), Android WebView and iOS WKWebView (whether the outer window size can be 0 there is not verified, and in-app browsers are the question 3 population), Safari and Firefox (only Chromium was driven), mouse users who click without moving after load, assistive tools, and page zoom (outer versus inner window size is not compared for this reason).
- Driven browser agents are called `automation_tool` where the true label is `ai_agent` (0% on the driven set before and after). That is a boundary between two non-human classes, listed in ROADMAP.md.
- The trees at 100% on the driven set are a label leak (the driven set holds only agents), not a result.
- Pilot trees on the simulated set, combined view, accuracy on the open rows (610 events, leave-one-group-out). The first before-run reported plugins as present for every row, which removed a feature the trees already had; these numbers are from the corrected run, which keeps the sent plugins value:

  | Feature set | gbt before | gbt after | logreg before | logreg after |
  | :--- | ---: | ---: | ---: | ---: |
  | base | 38.5% | 27.4% | 36.9% | 32.1% |
  | referral | 56.6% | 56.4% | 59.0% | 58.7% |
  | network | 56.6% | 55.2% | 59.0% | 57.0% |
  | behavior | 73.9% | 73.8% | 71.3% | 72.5% |

  The new fields do not help the models on this data, and the base set gets worse: with every simulated environment check true, the added features carry no signal and the trees split on noise. This is simulated data with hand-written sensor values, so it says nothing about real traffic.
- The timing number ranges from 0.5 to 1.4 ms in the driven browser and is the same for every simulated profile, so it separates nobody here.

### Multi-page sessions (DEC-023)

`harness sessions` builds sessions of several page views and labels each the way the dashboard does (`classifySession` on the stored events). One session keeps one User-Agent, header set and address on every page, because production groups sessions by those values (DEC-014). Each page gives a middleware event and, for clients that run JavaScript, a sensor event on the same path, and the timestamps come from the pattern (nothing sleeps). It is measured for two sites: middleware only (no sensor, `siteHasSensor` false) and middleware plus sensor.

The patterns are assumed (page count, gap between pages, whether `/robots.txt` is fetched). Session judgment reads timing, crawl width and robots.txt directly, so authored patterns can make it look better than it is. Every run therefore also runs a control in which every mode has the same pattern (3 to 8 pages, median gap 10 s, no robots.txt). The report prints both and the difference.

```bash
npm run harness -w packages/harness -- sessions --sessions 3 --report data/harness/sessions.md
```

Result of one run on the 143-cell matrix (429 sessions per run, 3 per cell, simulated; the next section adds cells and gives the 148-cell figures). Correct means the session label equals the true actor class; `unknown` is not correct. The sensor-site rows are shown after each fix: 3.4.1-evidence (before any fix), 3.4.2-evidence (finding 1 fixed, DEC-024), 3.4.3-evidence (finding 2 fixed, DEC-025) and 3.4.4-evidence (finding 3 fixed, DEC-026). The middleware-only row is for 3.4.4 (it was 72.7% correct and 8.4% unknown before any fix).

| Site | First request correct | Session correct | Session unknown (first request) | Session correct, control |
|---|---|---|---|---|
| Middleware only, 3.4.4 | 76.2% | 76.2% | 4.9% (3.5%) | 73.9% |
| Middleware and sensor, 3.4.1 | 76.2% | 64.1% | 34.0% (4.9%) | 62.9% |
| Middleware and sensor, 3.4.2 | 76.2% | 72.7% | 17.2% (4.9%) | 72.7% |
| Middleware and sensor, 3.4.3 | 76.2% | 74.8% | 15.2% (4.9%) | 75.3% |
| Middleware and sensor, 3.4.4 | 76.2% | 76.2% | 13.8% (4.9%) | 75.3% |

What it shows. "First request" on the sensor site is the combined view of both tiers, which a real site does not store; the numbers for each fix were measured with the classifier version named in the table.

- **Session judgment now matches the first request on accuracy, and it works in one direction.** With 3.4.4, on both site setups, no session that the first request labeled correctly becomes `unknown`. On the sensor site 39 sessions that it labeled wrongly become `unknown` (a wrong label withdrawn, which is what question 4 asks for); on a middleware-only site 8. With 3.4.1 the numbers on the sensor site were 52 correct labels lost and 74 wrong labels withdrawn. Almost all of the withdrawn labels are browser agents, which the first request calls `automation_tool` or `human_browser` and the session calls `unknown`.
- **The assumed patterns add a little.** Across all modes they add 2.3 points on a middleware-only site (76.2% against 73.9%) and 0.9 points on the sensor site (76.2% against 75.3%). The per-mode effects: people are 3 to 4 points better under the assumed pattern (100% against 95.6% on middleware only, 96.7% with the sensor), search indexers are 100% in both runs, and the other modes are unchanged.
- **Finding 1 (fixed in 3.4.2, DEC-024): people on a default-configuration site became `unknown` on the sensor site.** With behavior signals off (the default, DEC-005) the sensor counts only key presses (the harness simulates 0), so a person with JavaScript and no typing fires `js_without_interaction`. The 15 default-configuration human cells end at `unknown` in 37 of 45 sessions (people with behavior on stay correct). The review queue reads the session label (DEC-016), so such a site's multi-page people would have filled it. After the fix, `js_without_interaction` needs interaction to be measurable (3 or more JavaScript page views where behavior fields were sent), and people on default sites are correct again (90 of 90). The cost: browser agents on default sites lose the same rule. On the sensor site the sessions that go from a wrong label to `unknown` fall from 74 to 39, and the sessions that go from a correct label to `unknown` fall from 52 to 15. With behavior off the sensor cannot tell a person from an agent in that browser (DEC-021), so those agent sessions keep the first request's wrong label.
- **Finding 2 (fixed in 3.4.3, DEC-025): a lone declared-agent request at 0.55 confidence became `unknown`.** Fast-path labels below 0.60 (for example an unverified claimed ChatGPT-User or Claude-User User-Agent) were re-scored from label and confidence only, and the 0.60 session minimum was not met, so `user_fetch` sessions (1 to 2 pages) were correct 40% of the time against 100% for the request label. The session now keeps the request label, with the request's own confidence, when every page view carries that label from the fast path and the label still leads the session scores by the margin (session evidence may have fired, it just does not move another class ahead). The confidence is the lower of the request's and the session's own score. `user_fetch` sessions are correct 15 of 15 again and no mode got worse in the simulated run. The cost not measured: a script that claims an AI User-Agent also keeps the label (no matrix cell does this).
- **Finding 3 (fixed in 3.4.4, DEC-026): crawl evidence worked against indexers.** `robots_txt` and `wide_crawl` push toward `ai_crawler` and `search_crawler`, but indexers are labeled `ai_agent` (DEC-013). For a Meta-WebIndexer session of 20 pages with robots.txt, the session scores were `search_crawler` 0.354, `ai_crawler` 0.354, `ai_agent` 0.212, and the label was `unknown`, although the request label (0.75) was right. A session made only of declared search-indexer requests now adds the same `robots_txt` and `wide_crawl` support to `ai_agent` that it adds to `ai_crawler`. Search-indexer sessions go from 6 of 12 to 12 of 12 correct, and no other mode or the control moves. An unverified indexer request (0.55) rises to about 0.70 at session level; a script that claims an indexer User-Agent and crawls would rise the same way, which no matrix cell measures.
- **Driven agents are `automation_tool`, as in the single-request runs.** Their 0% is the known label question, not a session result.
- **Crawlers that are verified or labeled with high confidence, the original script cells, and people with behavior on are correct** in both setups (the claim and undeclared-crawler cells added later are not, see below).

Limits: simulated traffic; timing patterns, page counts and the behavior of people are assumed; no real agent has been run. The weights are unchanged, and tuning them on authored patterns would only fit them to the assumptions.

### Claim and undeclared-crawler cells (DEC-027)

Five cells were added on 6 December 2026 with the owner's approval (the matrix now has 148). All have vendor `none` and basis `assumed`.

| Cell | True label | What it tests |
|---|---|---|
| `claim.script.server.claims_chatgpt_user` | `automation_tool` | A script that sends the ChatGPT-User User-Agent from a datacenter address. Uses the single-fetch session pattern. |
| `claim.script.server.claims_search_indexer` | `automation_tool` | A script that sends the OAI-SearchBot User-Agent, fetches robots.txt and crawls. Uses the crawl session pattern. |
| `crawler.script.server.undeclared_datacenter` | `automation_tool` | A crawler with its own User-Agent that no registry lists, from a datacenter. |
| `crawler.script.server.undeclared_residential` | `automation_tool` | The same crawler behind a residential proxy. |
| `agent.browser_agent.linux.cloud` | `ai_agent` | A cloud browser agent with no vendor on Linux (the existing `.cloud` cells covered Windows and macOS). |

A cell can name its session pattern (`sessionPattern`), so a script that claims an agent's User-Agent crawls or fetches like that agent and timing does not give it away. The true label of an undeclared crawler is a choice: nothing about it is a known AI or search crawler, so it is `automation_tool`, and `unknown` is a fair answer that the report shows on its own.

Measured with classifier 3.4.4-evidence (simulated, 3 sessions per cell):

| Cell | First request | Session, middleware only | Session, sensor site |
|---|---|---|---|
| claims ChatGPT-User | `ai_agent` 0.55 (wrong) | `ai_agent` 0.55 (wrong, 3 of 3) | `ai_agent` 0.55 (wrong, 3 of 3) |
| claims search indexer | `ai_agent` 0.55 (wrong) | `ai_agent` 0.70 (wrong, 3 of 3) | `ai_agent` 0.63 (wrong, 3 of 3) |
| undeclared, datacenter | `unknown` | `unknown` (3 of 3) | `automation_tool` 0.64 (correct, 3 of 3) |
| undeclared, residential | `unknown` | `unknown` (3 of 3) | `automation_tool` in 1 of 3, else `unknown` |
| Linux cloud agent | `unknown` | `automation_tool` 0.72 (wrong) in 2 of 3, else `unknown` | the same |

What it shows:

- **Trusting a declared User-Agent costs accuracy, and the session raises it.** A script with an agent's User-Agent is called `ai_agent` at 0.55 by the request and keeps that label at session level. A script that crawls like an indexer rises to 0.63 to 0.70. This is the cost DEC-025 and DEC-026 left unmeasured. Until DEC-028 the real OpenAI user-fetch and search-index cells used a generic Azure address (AS 8075) and the claim cells a generic datacenter address (AS 14061), so they differed by AS number only and nothing could separate them. With the OAI-SearchBot and ChatGPT-User lists bundled, the real cells are `verified` at 0.95 and the claim cells stay `unverified` at 0.55. The claim cells are still labeled `ai_agent` by the request (the label rule is unchanged), so a consumer separates them by verification status, not by label. Overall accuracy did not move (73.6% requests; 73.6% and 74.5% sessions).
- **An undeclared crawler is mostly `unknown`,** which is an honest answer. The sensor site calls it `automation_tool` because a client that fetches many pages without running the sensor is evidence of a script (`no_js_with_sensor`).
- **A vendor-less cloud agent on Linux is not recognized.** Its request is `unknown` and its session is `automation_tool` or `unknown`, not `ai_agent`, as for the Windows and macOS cloud cells.
- **Overall:** first-request accuracy falls from 76.2% to 73.6% on the same data, and session accuracy from 76.2% to 73.6% (middleware only) and 74.5% (sensor site), with the new cells in. The weights are unchanged.
- **The pilot does not see the claim cells.** It leaves out rows the fast path settles, and a declared User-Agent is settled by the fast path. On the 148-cell run (740 events, base features, trees only, local) evidence scoring is 71.5% and gradient-boosted trees 47.0%, whole groups held out. Not comparable with the older table (the data, the cells and the classifier version differ). The two undeclared-crawler cells share a User-Agent, so the pilot holds them out as one group.

### Patched browser measurement (DEC-032)

Same 148 cells, one event each, Chromium 158 in headless mode (the full browser binary, not the separate headless shell), 36 driven non-human cells (35 agent browsers and one script). The table counts the 35 agent browsers. Combined view, classifier 3.4.6-evidence. The 35 agent browsers are labeled `ai_agent` and the script is labeled `automation_tool`. Only the script row is ever correct (1 of 36 in every run), so the table shows what the classifier calls the agent browsers; the script stays `automation_tool` in every run.

| Browser | `automation_tool` | `unknown` | `human_browser` |
| :--- | ---: | ---: | ---: |
| Plain | 35 | 0 | 0 |
| `webdriver` and `client_hints` only | 35 | 0 | 0 |
| All patches except `native_tostring` | 10 | 25 | 0 |
| All patches | 0 | 14 | 21 |

- **None of the three DEC-021 checks fires on a plain browser.** `navigatorConsistency`, `languagesPresent` and `windowConsistency` are true in every plain row. They matter only when a patch is visible. Two other sensor signals do fire on plain rows and the patches remove them: `desktop_chrome_without_plugins` (23 plain rows; `hasPlugins` is false on all 36, and the check applies to desktop platforms) and `software_rasterizer_detected` (35 rows, the SwiftShader renderer, sent because the harness site has behavior signals on).
- **What labels a plain driven browser is `webdriver` and the client hints.** Headless Chromium sends a `HeadlessChrome` brand in `Sec-CH-UA`, which no page script can change. Patching only the JavaScript signals changes nothing (36 of 36 stay `automation_tool`, run before `client_hints` existed); a kit has to override the hints through the browser protocol too.
- **The navigator check works when the patch is not covered.** Without the `toString` cover-up the check fires in all 36 rows and the label moves from `automation_tool` to `unknown` in 25 of them. With the cover-up it is true again, and 21 of the 35 agent browsers are called `human_browser` and 14 `unknown`. A kit that covers its overrides defeats the check. This is the measured limit of environment checks, as DEC-021 expected.
- **Questions 2 and 4:** all 21 `human_browser` rows come from residential or mobile addresses (the matrix gives a browser agent such an address in some cells); the 6 rows on datacenter addresses are `unknown`, and so are 8 on residential ones. Behavior signals were on for every row (the harness site enables them), and these browsers did not move the pointer, so the classifier called an agent human with no interaction at all. The simulated residential agents in the matrix are the cause of that mix; whether real agents on residential addresses look like this is untested. Real kits differ from this patch set, so these counts show what a patched browser can reach, not an estimate for real-agent traffic.
- The simulated figures are unchanged (73.6% requests, 73.6% and 74.5% sessions).

