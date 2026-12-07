# Real-agent runs

The harness matrix is mostly assumed profiles and simulated sensor values. These runs record real traffic with `harness serve`, so the profiles can be confirmed or corrected and the pilot can be read per provenance (`real_agent`). They serve README question 2 (agents versus people), question 3 for the in-app links, and question 4 (the share that stays `unknown`).

Expect a few dozen events per run. That is enough to read what each agent sends. It is not enough for an accuracy figure.

## What you need

- A machine you control with Node 20 or later and this repository built (`npm ci`, `npm run build`). The cloud session that builds the tooling cannot take inbound connections, so `serve` does not run there.
- A public HTTPS URL that forwards to the machine, such as a tunnel or a small server. Two requirements:
  - It must pass the original `Host` header through to the server, and `--public-url` must be that same URL. Run 3 checks signatures against the `Host` the server receives; if the tunnel rewrites it, every signature comes back `invalid`.
  - Add `--trust-forwarded-for` so each visit gets the visitor's address and not the tunnel's. Only do this behind a proxy you control.
- The IP-to-ASN table, for network type: download `https://iptoasn.com/data/ip2asn-combined.tsv.gz` to `packages/harness/data/asn/ip2asn-combined.tsv.gz`. Without it every network type is `unknown`.

## Option: send the visits to a dashboard too

`serve --forward-url <dashboard> --forward-site-id <site id>` (with the site's API key in `HARNESS_FORWARD_API_KEY`) also sends every recorded visit to a TrafficPulse dashboard, so its whole pipeline sees real agents: queue, sessions, review, decision model, alerts and exports. The middleware payload goes as it is; the sensor payload goes with the visitor IP from the middleware and the browser's beacon headers. Both arrive as integration tier 2, because the forwarder holds the key, so the dashboard's tier counts do not describe these visits. The page path keeps the run, cell and visit id, so dashboard events (for example from `GET /api/v1/export/events`) join back to the cell labels in the records file.

## Option: a temporary test site on Render

You can host the test site on Render instead of a tunnel from your machine (DEC-030). Nothing is created until you decide to run the agents. Keep it temporary: pull the records, then delete the service.

What to know first:

- A free web service spins down after 15 minutes without traffic and loses its local files when it does. It has no persistent disk and no SSH. Pull the records (below) after every run, and expect to lose any not pulled before an idle spin-down. A paid instance stays up; check Render's current price before choosing one. A persistent disk needs a paid plan.
- The repository is public, so Render needs no GitHub access to build it.
- Render holds the raw requests of your test visits while the service exists, and its own logs record requests. Use it for your own devices and agents only.

Steps (the build and start commands were run from a fresh clone with the table stubbed out):

1. Choose a random run id and a records token. Keep both private; the run id is what names the pages.
   ```bash
   RUN=r$(date +%Y%m%d)-$(openssl rand -hex 6)
   TOKEN=$(openssl rand -hex 24)
   ```
2. Create a web service from this repository. Set the environment variables `NODE_VERSION` to `22` and `HARNESS_RECORDS_TOKEN` to the token (as a secret, never in the repository). Build command, which builds only what `serve` needs and downloads the ASN table:
   ```bash
   npm ci && npm run build -w packages/classifier -w packages/middleware -w packages/harness && mkdir -p packages/harness/data/asn && curl -fsSL --compressed https://iptoasn.com/data/ip2asn-combined.tsv.gz -o packages/harness/data/asn/ip2asn-combined.tsv.gz && gunzip -t packages/harness/data/asn/ip2asn-combined.tsv.gz
   ```
   (`-f` and `gunzip -t` make the build fail on a bad table, which would otherwise leave every network type `unknown` without a warning.)
   Start command (replace the name and the run id):
   ```bash
   node packages/harness/dist/harness/src/cli.js serve --host 0.0.0.0 --port $PORT --public-url https://<name>.onrender.com --trust-forwarded-for --forwarded-hops ${HARNESS_FORWARDED_HOPS:-1} --records-endpoint --run-id <run id> --asn-db packages/harness/data/asn/ip2asn-combined.tsv.gz --out /tmp/real.jsonl
   ```
3. Check the client address first. Open one cell URL from your own phone or laptop, wait about 15 seconds (a visit is written 10 seconds after the last tier arrives), pull the records (step 6) and run `inspect` on them. The network type and AS number must be those of your own connection. On Render in December 2026 `X-Forwarded-For` had 3 entries and the client was the third from the right, so set `HARNESS_FORWARDED_HOPS` to `3` before the first deploy. If the network is still Render's or Cloudflare's, or `basis` is `not_routed`, set the variable one higher (saving it redeploys, and a free service loses its records, so pull them first) and try again. `inspect` shows `xff_entries`, the number of `X-Forwarded-For` entries the site saw, and `basis`, why a network type is unknown. Do not start an agent run until this matches. Remove these test visits by visit id (see "Read the results").
4. Make the links file on your machine. Run `serve` locally with the same `--run-id` and the same `--public-url`, then stop it. It writes `data/harness/<run id>-links.html`. Open that file and give each agent its URL.
5. Before each run, open the site yourself. A free service that has spun down answers with a loading page for about a minute, and answers `/robots.txt` with "Disallow: /" itself, so an agent that arrives then sees Render's page and not the harness. Wait until a cell URL loads.
6. Pull the records after each run, from your machine:
   ```bash
   curl -sS -H "Authorization: Bearer $TOKEN" https://<name>.onrender.com/_records -o data/harness/real-1.jsonl
   ```
7. When all runs are done and pulled, delete the service. That removes the records on Render.

## Run 1 (6 December 2026)

The owner ran the Render option from a phone, with no desktop machine. 39 visits were recorded on the second service (`HARNESS_FORWARDED_HOPS=3`), plus 6 on a first service where every network type was `unknown` because the hop count was 1. The rows stay on the owner's side (DEC-022); only these aggregates are in the repository.

Labels of the 39 visits: 32 `unknown`, 4 `human_browser`, 2 `automation_tool`, 1 `ai_agent`. Networks: 31 datacenter, 8 residential or mobile. What the visits showed:

- Pointer movement works on real traffic. Two remote Windows desktops (BrowserStack) driven by a person with real mouse movement were `human_browser` (0.9) on a datacenter network. The same service without pointer movement gave `unknown` (0.4). Most of the 32 `unknown` rows are remote-desktop sessions (BrowserStack, Browserling) on hosting networks: a person on a datacenter address, which the classifier correctly does not call either way.
- A visit made through a ChatGPT link with a real browser (Linux Chrome, a real GPU, a residential network) was `human_browser` when `navigator.webdriver` was false and `automation_tool` when it was true. Which agent made it is not confirmed.
- A cloud browser with the `Claude-Agent/1.0` User-Agent token from a Google Cloud network was `ai_agent`, from the User-Agent only.
- A Linux Chrome on an Azure network had `navigatorConsistency=false`, the first real firing of the navigator check, and was `automation_tool`.
- A Firefox visit that was likely Tor Browser came from a network not on the hosting list and was `human_browser`.
- Link previews and fetchers (Google Lens, a WhatsApp preview, two Linux fetchers) had no sensor beacon, as expected.
- No agent sent `Signature-Input` or `Signature-Agent` headers, so signature verification is still untested on real traffic.
- On the owner's Android phone the sensor beacon fires about 2 seconds after load, so phone visits carry no scroll or pointer behavior.

Not tested: ChatGPT agent, Gemini, Comet and Copilot runs with a confirmed agent, a range-verified agent visit, a signed request, and a person on a home PC. The data is too small and too uncertain in its labels to change weights or profiles; no profile was moved to `observed`.

## Run 2 (6 December 2026)

The owner had ChatGPT drive two cloud browser and fetch services (TinyFish and Firecrawl) against the Render test site, with the visits forwarded to a dashboard (`--forward-url`) that ran the full pipeline and the Gemini Decisions API in shadow mode (DEC-022 opt-in for this test deployment only). ChatGPT recorded the visit ID of each visit it made, so 36 visits have a confirmed tool and mode. Rows stay off the repository; these are aggregates.

Confirmed visits (labels from the orchestrator's log):

| Tool and mode | Network | Page script ran | Visits | Evidence scoring: automation | Gemini (shadow): automation |
| :--- | :--- | :--- | ---: | ---: | ---: |
| TinyFish browser | AWS (AS16509) | yes | 18 | 18 | 1 |
| Firecrawl browser | Residential proxy (Cox AS22773, Comcast AS7922) | yes | 6 | 6 | 6 |
| Firecrawl scrape | Residential proxy (Cox AS22773) | no | 6 | 0 (all `human_browser`) | 6 |
| TinyFish fetch | AWS (AS16509) | no | 6 | 0 (all `unknown`) | 0 (all `human_browser`) |
| **Total** | | | **36** | **24** | **13** |

A rule of "automation when either says so" would have caught 30 of 36. Neither caught TinyFish fetch: a Chrome User-Agent from AWS that never runs the page script.

Visits without a confirmed label (45, after removing the owner's own link previews and a smoke test):

- 29 follow the same timing and network pattern as the confirmed visits (two cloud-browser visits through Cox, then two Cox fetches and two AWS fetches) and are most likely the same two tools. Evidence scoring and Gemini gave them the same answers as the confirmed rows.
- 5 visits ran the page script on the ChatGPT browser-agent link (4 from Datacamp/CDN77 AS60068, 1 Firefox from Huawei Cloud AS136907), although ChatGPT reported its own browser as unavailable. 2 more Firefox visits from Huawei Cloud came on the fetch link. The 4 Datacamp visits were `automation_tool`; the 3 Firefox visits were `human_browser`, from a network that was not on the hosting list. The source is not known.
- 4 visits on the ChatGPT user-fetch link came from rotating residential networks, although ChatGPT reported an access error. 3 more no-script fetches came from other networks (Cogent and two small ISPs).
- 2 visits with the User-Agent `node` from Google Cloud were `unknown`.

What the run showed:

- When the page script runs, evidence scoring flagged every Chrome-based automated browser (24 of 24 confirmed, 36 of 36 including the attributed rows), on datacenter and residential networks alike.
- Without the page script, a residential proxy makes a fetcher look like a person to evidence scoring. Gemini caught those (6 of 6) but called every AWS visit human, including the 18 TinyFish browsers. The two make different mistakes; neither is better overall on this run.
- Neither ever answered `ai_agent`: these tools send no vendor token and no signature.
- Firefox-based automation is not caught by the sensor checks, which target Chromium.

Changes made from this run (DEC-045): Huawei Cloud (AS136907, AS55990) and Datacamp/CDN77 (AS60068) added to the hosting list; the network-name check also matches "clouds" and "cdn" followed by digits; the bare `node` and `undici` User-Agents are script HTTP clients. No weight or threshold changed. Follow-up (DEC-046, 7 December 2026): a page view from a hosting network with no sensor beacon after 30 seconds is now session evidence (the TinyFish fetch pattern becomes `automation_tool`), `DECISION_MODEL_SCOPE=no_script_residential` limits the model to the traffic where it helped, and the sensor reports its engine so a Chromium driver with a Firefox User-Agent is caught. Not built: checks for Firefox's own automation (no Firefox sample) and rotating-proxy detection (no reliable link without a new identifier).

Cost: about 2.30 USD of TinyFish credit and 313 Firecrawl credits, on free or trial plans.

## Start the server

```bash
cd packages/harness
npm run harness -- serve --port 8787 --public-url https://<your-public-host> --trust-forwarded-for --asn-db data/asn/ip2asn-combined.tsv.gz --out data/harness/real-1.jsonl
```

It prints where it wrote the links file (`data/harness/<runId>-links.html`). Open that file on your machine. It groups the URLs by run and gives the instruction for each. The file is never served: the public site has no page that lists the cell URLs, because a crawler that followed them would add visits with the wrong label.

`/robots.txt` on the test site allows everything while it runs, so agents that honor robots.txt will not refuse the pages. A free Render service that has spun down answers it with "Disallow: /" itself.

## The runs

Each URL redirects to a fresh visit, so every page view is recorded on its own. Use one URL per visit and write down which device, browser and agent you used.

| Run | Who | What to do | What to look at |
| :--- | :--- | :--- | :--- |
| 1 | You, with Claude in Chrome, Comet or Copilot in Edge | Open the URL in the agent, behavior signals on (the test site always turns them on). Use the `anthropic`, `perplexity` or `microsoft` row for the product and the operating system. Ask the agent to open the page and read it. Do not touch the mouse or keyboard while it works: with behavior on, your own pointer movement would be recorded as the agent's. | Whether the pointer, environment and timing fields differ from a person's. The label the classifier gives. |
| 2 | You, by hand | Paste the URL into the address bar of each device you have. Move the pointer, scroll and click as usual. Use the row for each device's operating system, because the label claims the platform. | The first real values for people: speed variation, click check, window and navigator checks. Any false positive. |
| 2b | You, in an AI app | Send the URL in a chat inside the app and tap the link in the reply. Do not paste it into a browser. | In-app browsers on Android and iOS: window, navigator and touch behavior. The label also says how the link opened (WebView, Custom Tab or Safari view), and you cannot always know. Treat that part as a claim: check the in-app status and `X-Requested-With` in `inspect`, and drop the visit if it does not match. |
| 3 | You, with ChatGPT agent | Ask it to open the `openai.browser_agent.linux` URL. | The signature status (`verified`, `invalid`, `unknown_key` and so on) and what else the agent sends. Keep one signed request as a test vector. |
| 4 | You, with a hosted browser agent in the cloud | Ask it to open the `.cloud` URL for the machine it runs on (Linux, Windows or macOS). | Whether any environment check fires on a real cloud agent. Most hosted agents run Linux; use the Linux cell for those and check the User-Agent in `inspect`, dropping visits whose operating system does not match the cell. |

The cells in each group were chosen so that the label is true for a real visit. Cells whose label claims a search, social or AI-answer referrer, and cells for people on a default install with behavior off, are left out. An agent opened on a bare URL sends no referrer, and the test site always turns behavior on.

A stealth-patched Playwright run is not part of these runs. Records from `serve` are marked `real_agent`, and a driven browser is not a real agent. The browser driver has its own option, `run --driver browser --browser-stealth` (DEC-032, docs/HARNESS.md), which marks rows `driven_browser` with `browser.variant: 'stealth'`.

## Read the results

```bash
npm run harness -- inspect data/harness/real-1.jsonl
```

For each record this prints the cell, visit id, provenance, classifier version and label, the network facts (network type, AS number, reverse DNS and signature status), the stored prediction for each tier, the evidence ids, the sensor fields and whether the behavior fields were present. A `CHECK:` line marks a record to look at before trusting it:

- `no_sensor_beacon`: a browser or human cell with no beacon. The agent may have fetched the page with a separate fetcher that runs no JavaScript.
- `middleware_ua_looks_like_a_fetcher`: the server-side request does not look like a browser. The visit may not be the agent's browser.
- `sensor_and_middleware_ua_differ`: the page and the beacon came from different clients.

Real agents often prefetch with a fetcher before the browser visit. Keep those records, because they show what a site really sees, and note them. To drop a visit that was a mistake (the wrong URL, a test click), remove its line by visit id:

```bash
grep -v '"visitId":"<visit id>"' data/harness/real-1.jsonl > data/harness/real-1.clean.jsonl
```

Then change a profile's `basis` from `assumed` to `observed` in `packages/harness/src/vendors.ts` only when a run matches it, and correct it when a run does not.

## Run the pilot on the results

```bash
npm run harness -- pilot-export data/harness/simulated.jsonl data/harness/driven.jsonl data/harness/real-1.clean.jsonl
.venv/bin/python pilot/evaluate.py
```

Read the report per provenance. Run `evaluate.py` locally. The decision-model runner skips `real_agent` rows (DEC-022): real rows hold your own User-Agent and headers, and the project owner decided they stay local.

## Privacy

Records keep the network facts, never the address. `run_model.py` skips `real_agent` rows for every backend (DEC-022), so real rows are scored locally only. They do hold the User-Agent and the allowlisted headers of your devices. They stay in the ignored `data/` folder. Do not commit or share them. Keep the links file private too.
