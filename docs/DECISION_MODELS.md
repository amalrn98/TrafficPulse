# Decision Model (Layer 4)

This page covers the decision model that will replace the hand-set evidence weights (README, "The decision model (System One)"). TrafficPulse keeps one reference model, the Google Gemini Decisions API, and a gradient-boosted tree baseline. Any other model can be used through the shared protocol (see [Using your own model](#using-your-own-model)). The final default is chosen by measurement on labeled TrafficPulse traffic from the Phase 2 test harness. The first pilot run is described under [Pilot results](#pilot-results-phase-2).

## Hosted option: Google Gemini Decisions API (Gemini Decision 1)

Google's hosted decision model is worth testing seriously. Its accuracy has to be measured on our own data.

| | Free tier | Paid tier |
| :--- | :--- | :--- |
| Price | Free | $0.10 per 1M input tokens; no output tokens are billed |
| Limits | 200 requests/min, 50,000 tokens/min, 10,000 requests/day | Higher, by billing tier |
| Data use | Used to improve Google's products, with possible human review | Not used to improve products; Google acts as processor under its data processing terms |

Sources: [Gemini Developer API pricing](https://aistudio.google.com/docs/pricing), [innFactory summary of limits and data terms](https://innfactory.ai/en/ai-models/google-gemini-decision-1/). Check both again before relying on them.

What this means for TrafficPulse:

- **Cost is low.** At about 500 input tokens per decision, one million decisions cost about $50 on the paid tier.
- **The free tier fits the pilot, not production.** 10,000 requests a day covers test-harness traffic and a second opinion on `unknown` events for a small site. It does not cover every request on a busy site.
- **Free-tier data terms rule out customer traffic.** Requests on the free tier may be reviewed by people and used for training. Visitor IPs, User-Agents and headers belong to our customers' visitors, so production traffic must use the paid tier (or the EEA rules, which apply paid-tier terms there). Even then, we should send derived evidence (network type, AS number, header checks), not raw IPs.
- **It is an API call per decision**, so it adds network latency and an outside dependency. The classifier must keep working when it is slow or down, as with every other optional layer.

Proposed use: run it in the Phase 2 pilot on test-harness traffic only. If its accuracy and calibration lead, offer it as an opt-in hosted backend on the paid tier, used only for events that the fast path and evidence scoring leave `unknown`.

## Pilot results (Phase 2)

The pilot is a report. It chooses no default model, changes no classification and ships no model file. It exists so that the choice in Phase 4 is made with a tested pipeline and known traps. The decision record is DEC-017.

### What was run

| Candidate | Run? | Why |
| :--- | :--- | :--- |
| Evidence scoring (current classifier 3.3.0) | Yes | The baseline. Its answer for each row is already stored in the harness record. |
| Gradient-boosted trees (LightGBM, exported to ONNX for the latency check) | Yes | The decided baseline model. Small, runs anywhere. |
| Logistic regression | Yes | A check on whether trees add anything over a linear model on the same features. |
| Google Gemini Decisions API | Yes, zero-shot | Free tier, harness rows only (see below). |

Any other model can be added with the runner (see [Using your own model](#using-your-own-model)). The framework takes any model that maps a feature row to class probabilities.

### Method

1. `harness pilot-export` turns each harness record into up to three rows, one per view: middleware only, browser sensor only, and both. Features come from the classifier's own evidence code (`collectEvidence`), so the learned model reads what the hand-set weights read, plus a few header and sensor flags.
2. Whole groups are held out, never random events. A fold holds out one vendor, one human platform or one script cell and trains on the rest. Repeats of one simulated cell differ only by visit id, so a random split would measure memorization.
3. Rows the fast path settles are left out of training and scoring: a declared identity (a User-Agent match, with or without verification), a verified identity, or an IP inside a vendor's published range. The README says the model decides only what layers 1 to 3 leave open. A "hybrid" line shows the whole view when the model answers the open rows and the classifier keeps its fast-path answers.
4. Features that identify a cell or mirror how the harness builds a profile are excluded: IP, AS number, reverse DNS name, path, run, cell and visit ids, Host header, User-Agent length, header count and viewport size.
5. Four feature sets are reported, each adding one group to the one before. `base` has no referral, no network lookup and no behavior signals. `referral` adds the referral type. `network` adds the network type. `behavior` adds mouse, scroll, interaction count, dwell time and software-renderer signals. The groups are the places where the harness data can encode the label (DEC-017). `base` is the headline.
6. `env_in_app` and the `X-Requested-With` flag are a weaker case of the same problem, because only human cells open inside an app. They stay in `base`. DEC-012 gives in-app status a small weight toward human, so the classifier uses it too.

Data (the 148-cell run of DEC-027 is simulated only, with no Playwright run, and is described in [HARNESS.md](HARNESS.md#claim-and-undeclared-crawler-cells-dec-027)): one simulated run (715 events from 143 cells, 5 repeats each) and one Playwright run (60 events from 30 cells), 27 hold-out groups. The matrix includes the shortcut-removing control cells from DEC-018. A first run on the 106-cell matrix gave much higher numbers, and the reasons are in DEC-017 and the list of shortcuts below. All of it is synthetic traffic with synthetic network facts (DEC-011). Read every number as a check of the pipeline, not as accuracy on real traffic. The confidence interval below is computed on cells, because events within a cell repeat.

The review queue export (`GET /api/v1/admin/review/export`) is not read. The pilot database here has no approved items, and its labels are for identifiers (a User-Agent, an AS number) and sessions, not for single requests, so they do not map to the per-request rows the pilot uses. Use of the export is a follow-up in [ROADMAP.md](../ROADMAP.md).

### Results

View: both tiers together, rows left open by the fast path: 662 events from 122 cells (7 rows left out). Classes present: human_browser and ai_agent.

| Feature set | System | Accuracy | Macro-F1 | ECE | Agent called human | Human called non-human |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| any | Evidence scoring | 66.5% | 42.9% | 0.276 | 65.3% | 0.0% |
| base | Gradient-boosted trees | 60.0% | 50.2% | 0.036 | 76.6% | 21.6% |
| base | Logistic regression | 60.0% | 50.2% | 0.039 | 76.6% | 21.6% |
| referral | Gradient-boosted trees | 60.7% | 58.0% | 0.349 | 47.3% | 35.2% |
| referral | Logistic regression | 62.2% | 61.0% | 0.189 | 33.8% | 39.8% |
| network | Gradient-boosted trees | 60.7% | 58.0% | 0.273 | 47.3% | 35.2% |
| network | Logistic regression | 61.5% | 59.9% | 0.276 | 38.3% | 38.6% |
| behavior | Gradient-boosted trees | 74.6% | 70.9% | 0.226 | 41.9% | 17.0% |
| behavior | Logistic regression | 73.6% | 69.4% | 0.205 | 45.0% | 17.0% |

Cell accuracy with a 95% interval (Wilson, on 122 cells): evidence scoring 72.1% (63.6 to 79.3), trees and logistic regression on `base` 56.6% (47.7 to 65.0). Middleware tier alone (669 events from 123 cells, 106 rows left out), `base` features: evidence scoring 66.8% accuracy, trees 61.6%, logistic regression 59.3%. Including the rows the fast path settles, the current classifier is right on 71.4% of the middleware view and the hybrid with trees on 66.8%.

What the numbers say:

- **On a default install, nothing here separates an agent in the person's own browser from a person.** With the shortcuts removed, evidence scoring is right on 66.5% of events, and the learned models are right on about 60%. The models are not better than the hand-set weights. Evidence scoring gets there by calling nearly everything human (it gets every human event right and 65.3% of agent events wrong). The models spread their errors the other way, calling 21.6% of human events agents.
- **Only the behavior signals help, and they are opt-in.** On the `behavior` set the trees reach 74.6%, and browser agents rise from 23.4% to 58.1% right. The tracker sends those fields only when a site turns behavior on (DEC-005). The result is still synthetic, since the harness builds the human and scripted pointer patterns itself.
- **Referral and network type no longer help.** Before the control cells, adding the referral type lifted the trees from 73.5% to 86.9%, because no agent cell had a referrer. With agent cells that arrive from a search result, a social post or an AI answer, it adds almost nothing (60.0% to 60.7%). The same went for platform: with cloud agents on Windows and macOS, accuracy on Linux events rose from 23.5% to 45.3%.
- **Probabilities are not usable as confidence.** Expected calibration error is low on `base` (0.036) only because the models are unsure everywhere (most predictions fall between 0.4 and 0.6, and they are right about half the time). With more features the error is 0.19 to 0.35. The evidence scores have 0.276. None of these can replace the confidence values (roadmap item in Phase 4).
- **Speed is not the issue.** The 24 KB ONNX tree model runs in about 0.006 ms per row (one thread, Intel Xeon @ 2.30 GHz, 4 vCPU, Python ONNX Runtime). LightGBM's own Python predict takes 0.24 ms. Building the features costs more: `classify()` itself takes about 0.10 ms at p50 in Node on the same machine. Latency was not measured inside the dashboard server.
- **What to do with it.** A model on single-request features will not close the local-agent gap. Session judgment (DEC-014), signed requests (DEC-015) and more sensor checks (DEC-021) are now built; the sensor checks moved only 25 simulated scripted-pointer events from `human_browser` to `unknown`. Real-agent data is the remaining answer. The open subset still has no crawler or search-crawler examples, and there are no real-agent records, so no model can be chosen from this data.

### How to run it

```bash
npm run build
cd packages/harness
npm run harness -- run --repeat 5 --out data/harness/simulated.jsonl
npm run harness -- run --driver browser --mode browser_agent,script --repeat 2 --out data/harness/driven.jsonl
npm run harness -- pilot-export data/harness/simulated.jsonl data/harness/driven.jsonl
```

```bash
python3 -m venv .venv && .venv/bin/pip install -r pilot/requirements.txt
.venv/bin/python pilot/evaluate.py
```

The second step writes `data/pilot/report.md` (every table) and `data/pilot/results.json`. Both are ignored by git. Add `real_agent` files from `harness serve` to the `pilot-export` command to include real traffic, and read the report per provenance. `run_model.py` skips `real_agent` rows for every backend (DEC-022), so real rows are scored locally only, and `evaluate.py` scores a model only on the rows it answered. The report header still says the data is simulated; ignore that line when real rows are present.

### Gemini Decisions API, zero-shot

Model `gemini-decision-1`, free tier, called through `run_model.py --gemini`. The input is the request state (User-Agent, filtered headers, browser checks, evidence ids) and one `choice` question with three options (a person in a browser, an AI agent, an automation tool). Only the open rows are sent, 662 in the combined view and 669 in the middleware view, all synthetic. On the free tier Google may use the data, so this is harness traffic only.

| View | Accuracy | Macro-F1 | ECE | Agent called human | Human called non-human | p50 | p95 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Combined, Gemini | 65.0% | 41.3% | 0.254 | 76.6% | 2.3% | 176 ms | 237 ms |
| Combined, evidence scoring | 66.5% | 42.9% | 0.276 | 65.3% | 0.0% | n/a | n/a |
| Middleware, Gemini | 65.3% | 34.6% | 0.258 | 76.6% | 2.3% | 176 ms | 231 ms |
| Middleware, evidence scoring | 66.8% | 35.7% | 0.176 | 65.3% | 0.0% | n/a | n/a |

- **No better than evidence scoring.** Gemini calls 170 of 222 agent events human (it calls 52 automation tools). Accuracy is 1.5 points lower and it makes more errors on agents. Zero-shot, on one request, it does not close the local-agent gap.
- **Option order does not matter here.** The API sorts option keys alphabetically before scoring, so a second run with the options reversed gave identical answers on all 1,331 rows.
- **Calibration is moderate.** ECE is 0.254, close to evidence scoring (0.276). The probabilities are better than the tree models' but not good enough to replace the confidence values on their own.
- **Latency** includes the internet round trip from the container, so it is an upper bound for a server near Google.
- **Limits.** Zero-shot only, one prompt, three options, synthetic data, no crawler examples in the open rows. A different prompt or fine-tuning is not tested. The free tier caps tokens per minute (50,000), so the runner stays under 40,000 and retries on rate limits.

## Using your own model

`packages/harness/pilot/run_model.py` scores the pilot rows with a decision model and writes predictions that `evaluate.py --predictions` compares with evidence scoring. It records the hardware it ran on (NVIDIA GPU, Apple silicon or CPU, found by `pilot/hardware.py`), so a latency figure always says where it was measured.

```bash
# Reference model: Gemini Decisions API (key in GEMINI_API_KEY, or added by the environment as a network secret)
python pilot/run_model.py --gemini --rows data/pilot/rows.jsonl --out data/pilot/gemini.jsonl
python pilot/evaluate.py --predictions data/pilot/gemini.jsonl

# Your own model: run a server that speaks POST /v1/systemone and point the runner at it
python pilot/run_model.py --name my-model --base-url http://127.0.0.1:8000 --rows data/pilot/rows.jsonl --out data/pilot/my-model.jsonl
```

The server receives `{"state": {...}, "questions": {"actor": {"type": "choice", "instructions": "...", "criteria": {"human_browser": "...", "ai_agent": "...", "automation_tool": "..."}}}}` and answers `{"answers": {"actor": {"probabilities": {...}}}}`. `--reverse-order` reverses the options to test order bias, and `--resume` continues an interrupted run. Only open rows (not settled by the fast path) are sent, one question per request.

### What leaves the machine

Only synthetic harness rows (`trafficpulse.pilot.row/1`). They hold the User-Agent, a filtered header set, the browser sensor flags and the evidence ids, and no address, path, id or host (a test checks this). The runner refuses the review-queue export and any other row schema. If you use a hosted model, those rows go to that provider. Real visitor data is never sent without opt-in.

## In the product (Phase 4)

The dashboard server can ask a decision model about each request that evidence scoring decided (DEC-039). It is off by default and starts in shadow mode, where it only records its answer.

```bash
# Train and export a tree model from the pilot rows (open rows only; real-agent rows need --include-real and the file must stay local)
python pilot/export_model.py --rows data/pilot/rows.jsonl --view combined --feature-set base --out data/pilot/tree-model.json

# Run it in the dashboard server, shadow mode
DECISION_MODEL=tree DECISION_MODEL_PATH=/models/tree-model.json

# Your own model (localhost needs no opt-in)
DECISION_MODEL=systemone DECISION_MODEL_URL=http://127.0.0.1:8000 DECISION_MODEL_NAME=my-model
```

- **Input.** `buildDecisionInput` (classifier package) builds the features and the text state. The pilot export uses the same function, so a model sees the same features in training and in the server.
- **Tree files.** `trafficpulse.tree-model/1` holds the classes, the feature names in order, the trees from LightGBM's `dump_model()`, where the training rows came from (with a `synthetic` flag and a hash of the rows file) and 40 parity samples. The server evaluates the trees in TypeScript; tests check the result against LightGBM within 1e-9.
- **Who it is asked about.** Only requests that evidence scoring decided. The fast path, verified identities, vendor IP ranges and session upgrades are never sent to it and never overridden.
- **Applying an answer.** In `unknown_only` or `open` mode, an answer changes the label only if its top class reaches 0.60 with a 0.15 margin over the next, the same rule as evidence scoring. The result is `inferred`, `decidedBy: decision_model`, with a `decision_model:<name>:<class>=<p>` evidence line. Confidence is capped at 0.9 while the model is uncalibrated.
- **Failures.** A timeout or error keeps the evidence-scoring label and is counted in `trafficpulse_decision_model_total{outcome}`.
- **Latency.** `node scripts/bench-decision-model.mjs`: on one x64 container core, about 9 µs to build the features and 7 µs to evaluate the 60-tree fixture (p50).

### Calibration (DEC-040)

`export_model.py --calibrate isotonic` (default) or `--calibrate sigmoid` adds a calibration to the model file. It is fitted on out-of-fold probabilities with whole groups held out, and its effect is measured with the calibrator held out by group too. The exporter prints the result and warns when the calibrated probabilities are almost constant.

Measured on the synthetic harness rows (open rows only, whole groups held out). Synthetic numbers; not accuracy on real traffic.

| View, features | Calibration | Accuracy before / after | Majority class | ECE before / after | Brier before / after | Spread |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| combined, base | isotonic | 47.0% / 71.5% | 71.5% | 0.183 / 0.004 | 0.590 / 0.433 | 0.020 |
| combined, base | sigmoid | 47.0% / 72.7% | 71.5% | 0.183 / 0.094 | 0.590 / 0.406 | 0.115 |
| middleware (3 classes), base | isotonic | 38.1% / 71.4% | 69.8% | 0.198 / 0.291 | 0.535 / 0.438 | 0.059 |
| combined, network | isotonic | 54.3% / 72.2% | 71.5% | 0.334 / 0.221 | 0.746 / 0.471 | 0.058 |
| combined, behavior (leaks the label, DEC-017) | isotonic | 72.2% / 82.1% | 71.5% | 0.242 / 0.142 | 0.494 / 0.296 | 0.159 |

Evidence scoring's confidence has an ECE of 0.276 on the same view. The isotonic result on `base` looks perfect (ECE 0.004) only because the calibrator learned the base rate: it gives nearly every request the same probability. The spread column catches that, and the server refuses a calibration with a spread below 0.02 for confidence. With no model that separates the classes on held-out groups, confidence values stay heuristic (`DECISION_MODEL_CONFIDENCE=heuristic`).

## Next steps

1. Measure more models with the same hold-out rules if you want to compare them (see above). Gemini zero-shot is done.
2. Add real-agent records (`harness serve`), undeclared crawler cells and multi-page visits, so the open subset covers crawlers and sessions.
3. Calibrate on held-out data (nested folds or a separate calibration split) and measure inside the dashboard server.
4. Pick the default by those numbers once real labeled traffic exists. The interface is in place (DEC-039); no model is the default yet.

## Gemini on real agents (run 2)

In real-agent run 2 the dashboard asked the Gemini Decisions API about every event, in shadow mode, with visitor data sent (an opt-in for that test deployment only). On the 36 visits with a confirmed tool, Gemini said automation for 13 and evidence scoring for 24. They miss different visits: Gemini caught all 6 no-script fetches through a residential proxy that evidence scoring called human, and called all 24 visits from AWS human, including 18 automated browsers that evidence scoring caught. Details are in [REAL_AGENT_RUNS.md](REAL_AGENT_RUNS.md#run-2-6-december-2026). The default stays off (DEC-045).

## Model choice and distribution (plan)

The plan for choosing and shipping a default model. The interface is built; no default is chosen and nothing is downloaded at start yet.

1. **Baseline: gradient-boosted trees.** Trained on our labeled traffic and exported to ONNX. The model file is small (KB to a few MB), so it is stored in this repo.
2. **Reference hosted model: the Google Gemini Decisions API.** Opt-in per customer. It charges per use and sends data to a third party.
3. **Your own model.** Any model behind the shared protocol can replace either of the above. Nothing else in the system changes.
4. **Final pick by measurement.** Whichever performs best on our labeled traffic becomes the default.

How the weights are shipped:
- GitHub rejects files over 100 MB, so only the gradient-boosted model is stored in this repo.
- Decision-model weights over 100 MB (including any fine-tuned versions) go in a model repo on Hugging Face. This repo pins the exact version by commit hash in its config.
- `docker compose up` downloads the pinned weights on first start. A Docker image with the weights already included is also offered.
- Before a model is adopted, its license, size and latency are checked and recorded.
