# Classifier Evaluation Methodology

## What the Regression Suite Measures

The file `packages/classifier/tests/evaluation.test.ts` contains 19 labelled fixtures that document expected behaviour for known traffic patterns. Each fixture has:

- A unique ID (eval_01 through eval_19).
- A textual description and provenance note.
- Expected actorType and verificationStatus.

Passing all 19 fixtures confirms there are no regressions against documented behaviour. It does not measure accuracy against unseen traffic.

## Why This Is Not an Accuracy Benchmark

1. **Fixture design contamination**: The 19 fixtures were written after the classifier was designed, using the same User-Agent strings and IP addresses that the classifier was tuned to recognise. A true accuracy benchmark requires a held-out set that was not used during development.

2. **Small sample size**: 19 samples are insufficient to estimate precision or recall at any statistically meaningful confidence interval. A 95% confidence interval on a proportion estimated from 19 samples spans roughly +/- 22 percentage points.

3. **No distribution weighting**: Real web traffic has a distribution of actor types that differs from a balanced 6-class dataset. A classifier with 100% regression pass rate on balanced fixtures may have high false positive rates on actual traffic where 90%+ of requests are human browsers.

4. **No adversarial distribution shift**: The evaluation set contains adversarial examples that match the classifier's known detection patterns. Novel evasion techniques (e.g., rotating residential IPs, realistic browser fingerprints on crawlers) are not represented.

## Documented Confidence Score Limitations

Confidence values in TrafficPulse are heuristic scores, not calibrated probabilities:

| Evidence Tier | Max Confidence | Justification |
|:---|:---|:---|
| Declared identity verified by IP range or reverse DNS | 0.95 | Network origin confirmed against the vendor's published data |
| Approved identifier (stored fact) | 0.90 | A person approved it, but the request is not otherwise verified |
| Approved IP range or AS number | 0.80 | Network-level fact. Other clients can share the network |
| Evidence scoring, no declared identity | 0.90 | Several independent signals agree |
| Signature match, not checked / scored claim | 0.75 | Declared identity only. User-Agent can be forged |
| Signature match, IP outside the vendor's ranges or reverse DNS failed | 0.55 | Claimed identity conflicts with network origin |
| Scores too close to call (`unknown`) | 0.40 | The evidence does not separate the classes |
| Empty or unrecognised request | 0.30 | Minimal evidence |

For evidence scoring, confidence is the top class's score, capped by the tier above. The weights in `packages/classifier/src/scoring/evidence.ts` are set by hand. They will be replaced by measured values once labelled traffic exists (Phase 2 and Phase 4).

Confidence never exceeds what the evidence tier allows. High confidence does not mean statistical calibration.

## How to Conduct a Real Evaluation

1. Deploy TrafficPulse in shadow mode alongside a known-good baseline for at least 30 days.
2. Collect a random sample of >= 1000 events.
3. Have human labelers annotate ground truth (at minimum: human vs. bot, with subtype if detectable).
4. Compute precision, recall, and F1 per class on the human-labelled set.
5. Report results with confidence intervals and the labelling process.
6. Publish the anonymised dataset so the community can validate.
