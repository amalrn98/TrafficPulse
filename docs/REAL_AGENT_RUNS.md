# Real-agent runs

The harness matrix is mostly assumed profiles and simulated sensor values. These runs record real traffic with `harness serve`, so the profiles can be confirmed or corrected and the pilot can be read per provenance (`real_agent`). They serve README question 2 (agents versus people), question 3 for the in-app links, and question 4 (the share that stays `unknown`).

Expect a few dozen events per run. That is enough to read what each agent sends. It is not enough for an accuracy figure.

## What you need

- A machine you control with Node 20 or later and this repository built (`npm ci`, `npm run build`). The cloud session that builds the tooling cannot take inbound connections, so `serve` does not run there.
- A public HTTPS URL that forwards to the machine, such as a tunnel or a small server. Two requirements:
  - It must pass the original `Host` header through to the server, and `--public-url` must be that same URL. Run 3 checks signatures against the `Host` the server receives. If the tunnel rewrites it, every signature comes back `invalid`.
  - Add `--trust-forwarded-for` so each visit gets the visitor's address and not the tunnel's. Only do this behind a proxy you control.
- The IP-to-ASN table, for network type: download `https://iptoasn.com/data/ip2asn-combined.tsv.gz` to `packages/harness/data/asn/ip2asn-combined.tsv.gz`. Without it every network type is `unknown`.

## Option: send the visits to a dashboard too

`serve --forward-url <dashboard> --forward-site-id <site id>` (with the site's API key in `HARNESS_FORWARD_API_KEY`) also sends every recorded visit to a TrafficPulse dashboard, so its whole pipeline sees real agents: queue, sessions, review, decision model, alerts and exports. The middleware payload goes as it is. The sensor payload goes with the visitor IP from the middleware and the browser's beacon headers. Both arrive as integration tier 2, because the forwarder holds the key, so the dashboard's tier counts do not describe these visits. The page path keeps the run, cell and visit id, so dashboard events (for example from `GET /api/v1/export/events`) join back to the cell labels in the records file.

## Option: a temporary test site on Render

You can host the test site on Render instead of a tunnel from your machine (DEC-030). Nothing is created until you decide to run the agents. Keep it temporary: pull the records, then delete the service.

What to know first:

- A free web service spins down after 15 minutes without traffic and loses its local files when it does. It has no persistent disk and no SSH. Pull the records (below) after every run, and expect to lose any not pulled before an idle spin-down. A paid instance stays up. Check Render's current price before choosing one. A persistent disk needs a paid plan.
- The repository is public, so Render needs no GitHub access to build it.
- Render holds the raw requests of your test visits while the service exists, and its own logs record requests. Use it for your own devices and agents only.

Steps (the build and start commands were run from a fresh clone with the table stubbed out):

1. Choose a random run id and a records token. Keep both private. The run id is what names the pages.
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

The owner ran the Render option from a phone, with no desktop machine. 39 visits were recorded on the second service (`HARNESS_FORWARDED_HOPS=3`), plus 6 on a first service where every network type was `unknown` because the hop count was 1. The rows stay on the owner's side (DEC-022). Only these aggregates are in the repository.

Labels of the 39 visits: 32 `unknown`, 4 `human_browser`, 2 `automation_tool`, 1 `ai_agent`. Networks: 31 data centre, 8 residential or mobile. What the visits showed:

- Pointer movement works on real traffic. Two remote Windows desktops (BrowserStack) driven by a person with real mouse movement were `human_browser` (0.9) on a data centre network. The same service without pointer movement gave `unknown` (0.4). Most of the 32 `unknown` rows are remote-desktop sessions (BrowserStack, Browserling) on hosting networks: a person on a data centre address, which the classifier correctly does not call either way.
- A visit made through a ChatGPT link with a real browser (Linux Chrome, a real GPU, a residential network) was `human_browser` when `navigator.webdriver` was false and `automation_tool` when it was true. Which agent made it is not confirmed.
- A cloud browser with the `Claude-Agent/1.0` User-Agent token from a Google Cloud network was `ai_agent`, from the User-Agent only.
- A Linux Chrome on an Azure network had `navigatorConsistency=false`, the first real firing of the navigator check, and was `automation_tool`.
- A Firefox visit that was likely Tor Browser came from a network not on the hosting list and was `human_browser`.
- Link previews and fetchers (Google Lens, a WhatsApp preview, two Linux fetchers) had no sensor beacon, as expected.
- No agent sent `Signature-Input` or `Signature-Agent` headers, so signature verification is still untested on real traffic.
- On the owner's Android phone the sensor beacon fires about 2 seconds after load, so phone visits carry no scroll or pointer behaviour.

Not tested: ChatGPT agent, Gemini, Comet and Copilot runs with a confirmed agent, a range-verified agent visit, a signed request, and a person on a home PC. The data is too small and too uncertain in its labels to change weights or profiles. No profile was moved to `observed`.

## Run 2 (6 December 2026)

The owner had ChatGPT drive two cloud browser and fetch services (TinyFish and Firecrawl) against the Render test site, with the visits forwarded to a dashboard (`--forward-url`) that ran the full pipeline and the Gemini Decisions API in shadow mode (DEC-022 opt-in for this test deployment only). ChatGPT recorded the visit ID of each visit it made, so 36 visits have a confirmed tool and mode. Rows stay off the repository. These are aggregates.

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
- 5 visits ran the page script on the ChatGPT browser-agent link (4 from Datacamp/CDN77 AS60068, 1 Firefox from Huawei Cloud AS136907), although ChatGPT reported its own browser as unavailable. 2 more Firefox visits from Huawei Cloud came on the fetch link. The 4 Datacamp visits were `automation_tool`. The 3 Firefox visits were `human_browser`, from a network that was not on the hosting list. The source is not known.
- 4 visits on the ChatGPT user-fetch link came from rotating residential networks, although ChatGPT reported an access error. 3 more no-script fetches came from other networks (Cogent and two small ISPs).
- 2 visits with the User-Agent `node` from Google Cloud were `unknown`.

What the run showed:

- When the page script runs, evidence scoring flagged every Chrome-based automated browser (24 of 24 confirmed, 36 of 36 including the attributed rows), on data centre and residential networks alike.
- Without the page script, a residential proxy makes a fetcher look like a person to evidence scoring. Gemini caught those (6 of 6) but called every AWS visit human, including the 18 TinyFish browsers. The two make different mistakes. Neither is better overall on this run.
- Neither ever answered `ai_agent`: these tools send no vendor token and no signature.
- Firefox-based automation is not caught by the sensor checks, which target Chromium.

Changes made from this run (DEC-045): Huawei Cloud (AS136907, AS55990) and Datacamp/CDN77 (AS60068) added to the hosting list. The network-name check also matches "clouds" and "cdn" followed by digits. The bare `node` and `undici` User-Agents are script HTTP clients. No weight or threshold changed. Follow-up (DEC-046, 7 December 2026): a page view from a hosting network with no sensor beacon after 30 seconds is now session evidence (the TinyFish fetch pattern becomes `automation_tool`), `DECISION_MODEL_SCOPE=no_script_residential` limits the model to the traffic where it helped, and the sensor reports its engine so a Chromium driver with a Firefox User-Agent is caught. Not built: checks for Firefox's own automation (no Firefox sample) and rotating-proxy detection (no reliable link without a new identifier).

Cost: about 2.30 USD of TinyFish credit and 313 Firecrawl credits, on free or trial plans.

## Run 3 (29 December 2026)

A temporary test site ran on free Google Cloud Run Starter Tier (`asia-southeast1`, `--max=1`, `--no-cpu-boost`, `726,367` ASN ranges loaded, `--forwarded-hops 1`). No domain mapping was created. The service was deleted after the records were pulled. All rows stay off the repository (DEC-022). Only these aggregates are recorded here.

Owner-triggered visits (`11` visits on two cell links: `openai.browser_agent.linux` used for both ChatGPT and Claude, plus `human.human_visit.android.direct` for five Chrome Android taps):

| Source (confirmed or inferred) | Network | Page script ran | Visits | Evidence scoring verdict | Key signals |
| :--- | :--- | :--- | ---: | :--- | :--- |
| Link preview or prefetch (inferred) | Mobile carrier (`AS55836`) | no | 1 | `automation_tool` (`0.782`, `Spoofed-Browser-Scraper`) | macOS `Chrome/137` UA with only `accept-encoding: gzip` and `host` |
| ChatGPT (`ChatGPT-User/1.0`) | Microsoft Azure (`AS8075`) | no | 1 | `ai_agent` (`0.95`, `ChatGPT-User`, `verified`) | Matched published CIDR `9.129.0.0/16`, no `sec-ch-ua*` or signature headers |
| Anonymous cloud browser (inferred browser fallback) | AWS (`AS16509`) | yes | 3 | `unknown` (`0.4`, top `automation_tool=0.416`) | Windows `Chrome/159`, `webdriver=false`, consumer laptop GPU string, `1280x720`, zero interaction, `dwell` about `2010 ms` |
| Claude (`Claude-User/1.0`) | Redacted by Cloud Run (`0.0.0.0`) | no | 1 | `ai_agent` (`0.55`, `Claude-User`, `unverified`) | Only `accept: */*` and `accept-encoding: gzip, deflate`, no signature headers |
| Owner Chrome Android taps | Mobile carrier (`AS55836`) | yes | 5 | `human_browser` (`0.75`) | `5/5` correct, `hasPlugins=false`, mobile GPU, `565x988`, zero false positives |

Automated live tests against the same Cloud Run URL (`17` visits, kept separate from the owner-triggered visits above):

- Built-in browser agent (`2` visits): Middleware alone answered `human_browser` (`0.746`). The browser sensor caught both as `automation_tool` (`0.9`, `inferred`) through `webdriver=true` and `SwiftShader`. It stayed `automation_tool` instead of `ai_agent` because it sent no vendor token or signature.
- Driven headless Chrome (`5` visits): Default headless and `--disable-blink-features=AutomationControlled` both scored `automation_tool` (`0.75`, `HeadlessChrome`). Stealth patching (spoofed `Chrome/131` UA against Chromium `158` `Sec-CH-UA`, masked `webdriver`, spoofed Intel GPU) still scored `automation_tool` (`0.721`) via `browser_version_hint_mismatch` and `navigator_object_modified`. Adding synthetic pointer movement (`mouseEntropy=1.91`, `clicks=16`) dropped it to `unknown` (`0.4`, top `automation_tool=0.423`). Android mobile emulation scored `automation_tool` (`0.81`).
- Synthetic HTTP, claim, rDNS, and signature controls (`10` visits): `curl/8.5.0`, `Python-urllib/3.12`, and Node `fetch` (`node`) each scored `automation_tool` (`0.75`). Full spoofed desktop Chrome headers without JavaScript scored `human_browser` (`0.746`). Claimed `ChatGPT-User/1.0`, `OAI-SearchBot/1.0`, `PerplexityBot/1.0`, `ClaudeBot/1.0`, and `GPTBot/1.2` all stayed `unverified` (`0.55`). Claimed `Googlebot/2.1` triggered live rDNS and failed with `no_ptr_record` (`unverified`, `0.55`). A forged `GPTBot/1.2` Web Bot Auth signature returned `signature.status: "error"`.
- Full dashboard replay (`24` payloads from the `17` automated visits against temporary local SQLite on `main` `a3c8063`): `24/24` ingested via `POST /api/v1/events`, `/api/health` returned `200`, `/api/v1/analytics` and `/api/v1/export/events` rejected site keys (`401`) and succeeded with `ADMIN_API_KEY` (`200`, `24` exported lines), `/api/v1/admin/review` returned `200`, and `/api/metrics` exposed `trafficpulse_ingest` counters (`200`).
- External tools that sent zero requests: The built-in URL fetcher refused the URL (`0` requests). The Gemini API key check returned `401 API_KEY_SERVICE_BLOCKED` on `Authorization: Bearer` and `400 API_KEY_INVALID` on `x-goog-api-key` (`0` requests).

What the run showed:

- This run recorded the first real range-verified AI agent visit (`ChatGPT-User/1.0`, `verified_cidr:9.129.0.0/16`, `0.95`).
- No real agent sent `Signature`, `Signature-Input`, or `Signature-Agent` headers.
- Cloud Run redacts GCP-to-GCP caller IPs to `0.0.0.0`. That prevented ASN lookup (`no_asn_data`) and CIDR verification for `Claude-User/1.0`, as well as ASN lookup for requests from the Google Cloud test VM.
- The `2`-second sensor flush is too short to distinguish zero-interaction AWS cloud browsers (`AS16509`, consumer laptop GPU string, `1280x720`) from a person who has not moved yet, so those three visits stayed `unknown` (`0.416`, below the `0.60` threshold).

Open follow-ups noted from this run (not changed yet):

- Add a delayed follow-up beacon (for example at `10` seconds) to collect interaction signals after load.
- Treat `0.0.0.0` as `not_routed` in `packages/classifier/src/server/asn.ts` and document Cloud Run GCP-to-GCP IP redaction in `docs/SELF_HOSTING.md`.
- Record Web Bot Auth `error` and `invalid` results inside middleware `evidence`.
- Return `204` or an empty icon for `/favicon.ico` in `packages/harness/src/site.ts`, and ignore `packages/harness/data/asn/` in `.gitignore`.

## Start the server

```bash
cd packages/harness
npm run harness -- serve --port 8787 --public-url https://<your-public-host> --trust-forwarded-for --asn-db data/asn/ip2asn-combined.tsv.gz --out data/harness/real-1.jsonl
```

It prints where it wrote the links file (`data/harness/<runId>-links.html`). Open that file on your machine. It groups the URLs by run and gives the instruction for each. The file is never served: the public site has no page that lists the cell URLs, because a crawler that followed them would add visits with the wrong label.

`/robots.txt` on the test site allows everything while it runs, so agents that honour robots.txt will not refuse the pages. A free Render service that has spun down answers it with "Disallow: /" itself.

## The runs

Each URL redirects to a fresh visit, so every page view is recorded on its own. Use one URL per visit and write down which device, browser and agent you used.

| Run | Who | What to do | What to look at |
| :--- | :--- | :--- | :--- |
| A | You, with Claude in Chrome, Comet or Copilot in Edge | Open the URL in the agent, behaviour signals on (the test site always turns them on). Use the `anthropic`, `perplexity` or `microsoft` row for the product and the operating system. Ask the agent to open the page and read it. Do not touch the mouse or keyboard while it works. | Whether pointer, environment and timing fields differ from a person. The label the classifier gives. |
| B | You, by hand | Paste the URL into the address bar of each device you have. Move the pointer, scroll and click as usual. Use the row for each device operating system. | First real values for people: speed variation, click check, window and navigator checks. Any false positive. |
| B2 | You, in an AI app | Send the URL in a chat inside the app and tap the link in the reply. Do not paste it into a browser. | In-app browsers on Android and iOS: window, navigator and touch behaviour. Check in-app status and `X-Requested-With` in `inspect`, and drop the visit if it does not match. |
| C | You, with ChatGPT agent | Ask it to open the `openai.browser_agent.linux` URL. | Signature status (`verified`, `invalid`, `unknown_key`) and other headers sent. Keep one signed request as a test vector. |
| D | You, with a hosted browser agent in the cloud | Ask it to open the `.cloud` URL for its operating system (Linux, Windows or macOS). | Whether any environment check fires on a real cloud agent. Check the User-Agent in `inspect`, and drop visits whose operating system does not match the cell. |

The cells in each group were chosen so that the label is true for a real visit. Cells whose label claims a search, social or AI-answer referrer, and cells for people on a default install with behaviour off, are left out. An agent opened on a bare URL sends no referrer, and the test site always turns behaviour on.

A stealth-patched Playwright run is not part of these runs. Records from `serve` are marked `real_agent`, and a driven browser is not a real agent. The browser driver has its own option, `run --driver browser --browser-stealth` (DEC-032, docs/HARNESS.md), which marks rows `driven_browser` with `browser.variant: 'stealth'`.

## Read the results

```bash
npm run harness -- inspect data/harness/real-1.jsonl
```

For each record this prints the cell, visit id, provenance, classifier version and label, the network facts (network type, AS number, reverse DNS and signature status), the stored prediction for each tier, the evidence ids, the sensor fields and whether the behaviour fields were present. A `CHECK:` line marks a record to look at before trusting it:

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
