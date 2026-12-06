# Decision Model Shortlist (Layer 4)

This is the shortlist for the decision model that will replace the hand-set evidence weights (README, "The decision model (System One)"). Nothing here is chosen yet. The final pick is made by measuring each candidate on labeled TrafficPulse traffic from the Phase 2 test harness.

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

## Next steps

1. Build the Phase 2 test harness and collect labeled traffic across the vendor x mode x platform matrix.
2. Run the shortlist, Gemini Decision 1 and a gradient-boosted tree baseline on the same labeled set. Measure accuracy per class, calibration (ECE), and p50/p95 latency on our own request size.
3. Pick the default by those numbers. Record the result in [DECISIONS.md](DECISIONS.md).
