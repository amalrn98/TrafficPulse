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
| The five shortlisted open models (2B to 4.5B) | No | No GPU in the build container, huggingface.co is not reachable from it, and the weights are about 9 GB. CPU latency would not match a GPU deployment. |
| Google Gemini Decisions API, OpenAI Decisions API | No | No API key. Both stay opt-in. Gemini's free tier would see harness traffic only. |

Each "No" is a follow-up in [ROADMAP.md](../ROADMAP.md). The framework takes any model that maps a feature row to class probabilities.

### Method

1. `harness pilot-export` turns each harness record into up to three rows, one per view: middleware only, browser sensor only, and both. Features come from the classifier's own evidence code (`collectEvidence`), so the learned model reads what the hand-set weights read, plus a few header and sensor flags.
2. Whole groups are held out, never random events. A fold holds out one vendor, one human platform or one script cell and trains on the rest. Repeats of one simulated cell differ only by visit id, so a random split would measure memorization.
3. Rows the fast path settles are left out of training and scoring: a declared identity (a User-Agent match, with or without verification), a verified identity, or an IP inside a vendor's published range. The README says the model decides only what layers 1 to 3 leave open. A "hybrid" line shows the whole view when the model answers the open rows and the classifier keeps its fast-path answers.
4. Features that identify a cell or mirror how the harness builds a profile are excluded: IP, AS number, reverse DNS name, path, run, cell and visit ids, Host header, User-Agent length, header count and viewport size.
5. Four feature sets are reported, each adding one group to the one before. `base` has no referral, no network lookup and no behavior signals. `referral` adds the referral type. `network` adds the network type. `behavior` adds mouse, scroll, interaction count, dwell time and software-renderer signals. The groups are the places where the harness data encodes the label by construction (below). `base` is the headline.
6. `env_in_app` and the `X-Requested-With` flag are a weaker case of the same problem, because only human cells open inside an app. They stay in `base`. DEC-012 gives in-app status a small weight toward human, so the classifier uses it too.

Data: one simulated run (530 events from 106 cells, 5 repeats each) and one Playwright run (32 events from 16 cells), 22 hold-out groups. All of it is synthetic traffic with synthetic network facts (DEC-011). Read every number as a check of the pipeline, not as accuracy on real traffic. The confidence interval below is computed on cells, because events within a cell repeat.

The review queue export (`GET /api/v1/admin/review/export`) is not read. The pilot database here has no approved items, and its labels are for identifiers (a User-Agent, an AS number) and sessions, not for single requests, so they do not map to the per-request rows the pilot uses. Use of the export is a follow-up in [ROADMAP.md](../ROADMAP.md).

### Results

View: both tiers together, rows left open by the fast path: 449 events from 85 cells (7 rows left out). Classes present: human_browser and ai_agent.

| Feature set | System | Accuracy | Macro-F1 | ECE | Agent called human | Human called non-human |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| any | Evidence scoring | 81.3% | 47.1% | 0.160 | 53.6% | 0.0% |
| base | Gradient-boosted trees | 73.5% | 58.5% | 0.102 | 64.3% | 17.8% |
| base | Logistic regression | 75.1% | 62.0% | 0.132 | 56.0% | 17.8% |
| referral | Gradient-boosted trees | 86.9% | 81.0% | 0.085 | 16.7% | 12.3% |
| referral | Logistic regression | 87.8% | 82.5% | 0.077 | 11.9% | 12.3% |
| network | Gradient-boosted trees | 85.7% | 79.0% | 0.092 | 22.6% | 12.3% |
| network | Logistic regression | 86.2% | 79.8% | 0.115 | 20.2% | 12.3% |
| behavior | Gradient-boosted trees | 100.0% | 100.0% | 0.005 | 0.0% | 0.0% |
| behavior | Logistic regression | 100.0% | 100.0% | 0.004 | 0.0% | 0.0% |

Cell accuracy with a 95% interval (Wilson, on 85 cells): evidence scoring 85.9% (76.9 to 91.7), trees on `base` 72.9% (62.7 to 81.2), logistic regression on `base` 74.1% (63.9 to 82.2). Middleware tier alone (456 events from 86 cells, 106 rows left out), `base` features: evidence scoring 81.6% accuracy, trees 72.4%, logistic regression 73.9%. Including the rows the fast path settles, the current classifier is right on 85.1% of the middleware view and the hybrid with trees on 77.6%.

What the numbers say:

- **Without the harness shortcuts, the learned models do not beat the hand-set weights.** On `base` features the trees are right on 73.5% of events against 81.3% for evidence scoring, and the whole-view hybrid is below the current classifier (73.9% against 81.6% on the combined view). Evidence scoring's score is mostly the human prior: it calls 53.6% of agent events human (agents that run in the person's own browser, such as Claude in Chrome, Comet, Copilot in Edge and the mobile apps) and gets every human event right. The models trade that for 17.8% of human events called agents.
- **Referral looks like a gain and is a harness shortcut.** Adding the referral type lifts the trees from 73.5% to 86.9%. The harness has no agent cell with an AI, search or social referrer, so any referral means a person. The classifier records a referral without weighting it for the same reason: an agent can arrive from an AI answer too. The earlier pilot reading, that the models beat evidence scoring on browser agents, came from this feature.
- **Platform is a second shortcut.** Every cloud browser agent in the matrix runs on Linux, so the models learn "Linux means agent" and call every Linux human visit and Linux AI-app link click an agent (about 24% accuracy on Linux events). Real Linux desktop visitors would be flagged.
- **The 100% result on `behavior` is the harness, not the model.** The harness gives every human cell pointer movement and a long dwell time and every agent cell none. The tracker only sends those fields when a site turns behavior on (DEC-005), so a default install shows every visitor with none. The set stays in the report as a leak check.
- **Probabilities are a little better than heuristic scores, and not calibrated.** On `base` the trees have an expected calibration error of 0.102 against 0.160 for the evidence scores (which were never meant to be probabilities), but the trees' top bin has a mean probability of 0.98 and is right 71.4% of the time. The data is too small and too uniform to replace the confidence values (roadmap item in Phase 4).
- **Speed is not the issue.** The 23 KB ONNX tree model runs in about 0.006 ms per row (one thread, Intel Xeon @ 2.30 GHz, 4 vCPU, Python ONNX Runtime). LightGBM's own Python predict takes 0.24 ms. Building the features costs more: `classify()` itself takes about 0.10 ms at p50 in Node on the same machine. Latency was not measured inside the dashboard server.
- **The data cannot support a choice.** The intervals on cell accuracy are wide, the open subset has no crawler or search-crawler examples (declared crawlers are all settled by the fast path, and the matrix has no undeclared crawler cells), and there are no real-agent records. What the pilot gives is a tested pipeline and a list of shortcuts to remove from the data before any model is trusted.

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

## Next steps

1. Run the open models and Gemini through the pilot framework on a machine that can (see the table above), with the same hold-out rules.
2. Fix the harness shortcuts: agent cells with referrers, human cells on Linux and without behavior signals, agent cells with scripted pointer movement. Then add real-agent records (`harness serve`), undeclared crawler cells and multi-page visits, so the open subset covers crawlers and sessions.
3. Calibrate on held-out data (nested folds or a separate calibration split) and measure inside the dashboard server.
4. Pick the default by those numbers in Phase 4. Record the result in [DECISIONS.md](DECISIONS.md).
