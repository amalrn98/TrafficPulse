# Decision Model Shortlist (Layer 4)

This is the shortlist for the decision model that will replace the hand-set evidence weights (README, "The decision model (System One)"). Nothing here is chosen yet. The final pick is made by measuring each candidate on labeled TrafficPulse traffic from the Phase 2 test harness. The first pilot run is described under [Pilot results](#pilot-results-phase-2).

Source: [Jev Decision Index](https://huggingface.co/spaces/multimodalart/jev-decision-index) 0.4.1, data generated 2026-12-04. Licenses were read from each model card on Hugging Face on 2026-12-06.

## Rules for the shortlist

- 0.4B to 4.6B parameters, so it can run on one small GPU next to the ingestion API.
- Apache 2.0 or MIT. Non-commercial licenses rule a model out, because TrafficPulse can be run commercially.
- Open weights on Hugging Face, so they can be pinned by commit hash.

## Shortlist

All latency figures come from the index: one NVIDIA RTX PRO 6000, one request at a time, on the index's mixed workload. Our requests are short (one event's evidence, five classes), so our latency should be lower, but it has to be measured. CPU latency will be much higher. "Full score" is the index's headline score; the reference Jev 1.14 scores 60.2. "ECE" is expected calibration error: lower means the probabilities can be trusted more, which matters because we want to use them as confidence values.

| Model | Params | License | Full score | Median latency | p95 latency | ECE | Weights |
| :--- | ---: | :--- | ---: | ---: | ---: | ---: | :--- |
| Adjudex-4B v7 | 4.54B | Apache 2.0 | 57.3 | 46 ms | 242 ms | 0.049 | [newsbang/adjudex-4b-v7](https://huggingface.co/newsbang/adjudex-4b-v7) |
| eshbartur | 4.21B | Apache 2.0 | 55.6 | 44 ms | 333 ms | 0.012 | [plantwaterer/eshbartur](https://huggingface.co/plantwaterer/eshbartur) |
| pplx-decider-flash-v1.2 | 4.54B | Apache 2.0 | 54.3 | 75 ms | 381 ms | 0.052 | [perplexity-ai/pplx-decider-flash-v1.2](https://huggingface.co/perplexity-ai/pplx-decider-flash-v1.2) |
| IVE-4B | 4.54B | Apache 2.0 | 52.8 | 49 ms | 242 ms | 0.016 | [illuin/IVE-4B](https://huggingface.co/illuin/IVE-4B) |
| Stealth Sheep 2B | 2.21B | Apache 2.0 | 41.1 | 35 ms | 87 ms | 0.046 | [yabel/stealth-sheep-2b-release](https://huggingface.co/yabel/stealth-sheep-2b-release) |

Notes:

- **Adjudex-4B v7** has the highest score among permissive small models.
- **eshbartur** and **IVE-4B** have the best calibration. eshbartur is a LoRA plus a classification head on Qwen3.5-4B, which makes fine-tuning on our labels cheap.
- **pplx-decider-flash-v1.2** is distilled from Perplexity's 27B decision models and comes from a known lab. Its newer v1.3 scores higher (55.1) but has no public weights listed on the index.
- **Stealth Sheep 2B** is the low-latency option: the best p95 of the permissive models and half the memory of a 4B model.
- All five are built on Qwen3.5 (Apache 2.0). In bf16, a 4B model needs about 9 GB of GPU memory, a 2B model about 4.5 GB. Both are above 100 MB, so they go in a Hugging Face model repo, pinned by commit, never in this repository.

Close alternatives: vLLM-SR d3.1-nano (2B, Apache 2.0, score 43.1, median 75 ms) and vLLM-SR d3-mini (4B, Apache 2.0, score 50.0).

## Strong models ruled out by license

| Model | Params | Full score | License |
| :--- | ---: | ---: | :--- |
| PKU-KCL-Meteor v1.5 (4B, 2B, 0.8B) | 4.54B / 2.21B / 0.85B | 59.3 / 47.2 / 36.9 | CC BY-NC 4.0 |
| Starlord v2.1 Preview (4B, 2B) | 4.54B / 2.21B | 58.1 / 43.2 | CC BY-NC-ND 4.0 |
| DawDun-4B v1 | 4.54B | 55.9 | CC BY-NC 4.0 |
| StartLux-Decision v1.1 2B | 2.27B | 40.1 | CC BY-NC 4.0 |
| GLiDE 2B and 0.8B | 1.88B / 0.75B | 43.2 / 35.9 | Fastino community license (custom) |
| SingVL S1 4B | 4.54B | 59.4 | No license stated on the model card |

These can be used for internal research and comparison only.

## Hosted option: Google Gemini Decisions API (Gemini Decision 1)

Google's hosted decision model is worth testing seriously. It is not on the Jev index, so its accuracy has to be measured on our own data.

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

Proposed use: run it in the Phase 2 pilot next to the open models above, on test-harness traffic only. If its accuracy and calibration lead, offer it as an opt-in hosted backend on the paid tier, used only for events that the fast path and evidence scoring leave `unknown`.

## Pilot results (Phase 2)

The pilot is a report. It chooses no default model, changes no classification and ships no model file. It exists so that the choice in Phase 4 is made with a tested pipeline and known traps. The decision record is DEC-017.

### What was run

| Candidate | Run? | Why |
| :--- | :--- | :--- |
| Evidence scoring (current classifier 3.3.0) | Yes | The baseline. Its answer for each row is already stored in the harness record. |
| Gradient-boosted trees (LightGBM, exported to ONNX for the latency check) | Yes | The decided baseline model. Small, runs anywhere. |
| Logistic regression | Yes | A check on whether trees add anything over a linear model on the same features. |
| Jev (hosted and open), Laya | No | Hosted Jev needs an account and sends data out. No GPU here for the open 27B model. |
| The five shortlisted open models (2B to 4.5B) | No | No GPU in the build container, and Hugging Face Jobs need a Pro plan or credits. A runner is ready (DEC-019). |
| Google Gemini Decisions API | Yes, zero-shot | Free tier, harness rows only (see below). |
| OpenAI Decisions API | No | No API key. Stays opt-in. |

Each "No" is a follow-up in [ROADMAP.md](../ROADMAP.md). The framework takes any model that maps a feature row to class probabilities.

### Method

1. `harness pilot-export` turns each harness record into up to three rows, one per view: middleware only, browser sensor only, and both. Features come from the classifier's own evidence code (`collectEvidence`), so the learned model reads what the hand-set weights read, plus a few header and sensor flags.
2. Whole groups are held out, never random events. A fold holds out one vendor, one human platform or one script cell and trains on the rest. Repeats of one simulated cell differ only by visit id, so a random split would measure memorization.
3. Rows the fast path settles are left out of training and scoring: a declared identity (a User-Agent match, with or without verification), a verified identity, or an IP inside a vendor's published range. The README says the model decides only what layers 1 to 3 leave open. A "hybrid" line shows the whole view when the model answers the open rows and the classifier keeps its fast-path answers.
4. Features that identify a cell or mirror how the harness builds a profile are excluded: IP, AS number, reverse DNS name, path, run, cell and visit ids, Host header, User-Agent length, header count and viewport size.
5. Four feature sets are reported, each adding one group to the one before. `base` has no referral, no network lookup and no behavior signals. `referral` adds the referral type. `network` adds the network type. `behavior` adds mouse, scroll, interaction count, dwell time and software-renderer signals. The groups are the places where the harness data can encode the label (DEC-017). `base` is the headline.
6. `env_in_app` and the `X-Requested-With` flag are a weaker case of the same problem, because only human cells open inside an app. They stay in `base`. DEC-012 gives in-app status a small weight toward human, so the classifier uses it too.

Data: one simulated run (715 events from 143 cells, 5 repeats each) and one Playwright run (60 events from 30 cells), 27 hold-out groups. The matrix includes the shortcut-removing control cells from DEC-018. A first run on the 106-cell matrix gave much higher numbers, and the reasons are in DEC-017 and the list of shortcuts below. All of it is synthetic traffic with synthetic network facts (DEC-011). Read every number as a check of the pipeline, not as accuracy on real traffic. The confidence interval below is computed on cells, because events within a cell repeat.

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
- **What to do with it.** A model on single-request features will not close the local-agent gap. The planned answers are session judgment (DEC-014), signed requests (DEC-015), more sensor checks (Phase 2 item 8) and real-agent data. The open subset still has no crawler or search-crawler examples, and there are no real-agent records, so no model can be chosen from this data.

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

The second step writes `data/pilot/report.md` (every table) and `data/pilot/results.json`. Both are ignored by git. Add `real_agent` files from `harness serve` to the `pilot-export` command to include real traffic, and read the report per provenance.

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

## Running the open models (plug and play)

`packages/harness/pilot/run_model.py` scores the pilot rows with a model from `pilot/models.json` and writes predictions that `evaluate.py --predictions` compares with evidence scoring. It detects the hardware first (`pilot/hardware.py`): NVIDIA GPU, then Apple silicon, then CPU. A model runs only if the detected GPU has enough VRAM (24 GB for the open models). Otherwise the runner prints the smallest Hugging Face Jobs flavor that fits (for example `l4x1`) and stops.

```bash
python pilot/resolve_revisions.py              # pin each model to a commit hash (needs Hugging Face access)
python pilot/run_model.py --rows data/pilot/rows.jsonl --out data/pilot/adjudex-4b-v7.jsonl --model adjudex-4b-v7 --download --start-server
python pilot/evaluate.py --predictions data/pilot/adjudex-4b-v7.jsonl
```

Rules: each registry entry must have a pinned `revision`; only open rows (not settled by the fast path) are sent; one `choice` question per request with the options human_browser, ai_agent, automation_tool in a fixed order (`--reverse-order` tests order bias); latency is client side after warm-up. The pplx and eshbartur entries use `pilot/shims/shim_server.py` and are untested against real weights.

### What goes to Hugging Face

Only synthetic harness rows (`trafficpulse.pilot.row/1`) go to a public dataset repo. They hold the User-Agent, a filtered header set, the browser sensor flags and the evidence ids, and no address, path, id or host (a test checks this). The dataset README says: synthetic requests from the test harness are sent to models published by third parties. Model code from those repos runs only inside a Hugging Face Job, without a token. Hugging Face Jobs need a Pro plan or prepaid credits. Real visitor data and the review-queue export are never sent.

## Next steps

1. Run the open models through the pilot framework on a machine that can (see the table above), with the same hold-out rules. Gemini zero-shot is done.
2. Add real-agent records (`harness serve`), undeclared crawler cells and multi-page visits, so the open subset covers crawlers and sessions.
3. Calibrate on held-out data (nested folds or a separate calibration split) and measure inside the dashboard server.
4. Pick the default by those numbers in Phase 4. Record the result in [DECISIONS.md](DECISIONS.md).
