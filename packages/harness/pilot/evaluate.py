#!/usr/bin/env python3
"""Decision-model pilot: gradient-boosted trees and logistic regression against the
evidence-scoring classifier, with whole groups (vendors, control groups) held out.

Input:  data/pilot/rows.jsonl, written by `npm run harness -- pilot-export <datasets...>`
Output: a Markdown report and a JSON file with every number in it.

What is scored: the rows the classifier's fast path did not settle (a declared identity, a
verified identity or a vendor-range IP closes those, README "How it is used"). The model never sees them,
neither for training nor for scoring. A hybrid line shows the whole-dataset result when the
model answers the open rows and the classifier's hard answers stay.

Why groups: simulated repeats of one cell differ only by visit id, so a random split would
measure memorization. Each fold holds out all rows of one vendor, one human platform or one
script cell, and trains on the rest.
"""
import argparse
import json
import math
import platform
import time
from collections import defaultdict

import lightgbm as lgb
import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.preprocessing import StandardScaler
from sklearn.pipeline import make_pipeline

VIEWS = ["combined", "middleware", "sensor"]
# Each set adds one group to the one before it.
# base: no referral, no network lookup, no opt-in behavior signals.
# referral: base plus referral type. The harness has no agent cell with a referrer, so any
#   referral means a person by construction.
# network: referral plus the network type (synthetic, assigned per profile).
# behavior: network plus the opt-in behavior signals, which the harness builds from the
#   profile, so expect this set to be inflated.
FEATURE_SETS = ["base", "referral", "network", "behavior"]
SEED = 7


def load(path):
    with open(path) as f:
        return [json.loads(line) for line in f if line.strip()]


def matrix(rows, names):
    return np.array([[r["features"].get(n, 0.0) for n in names] for r in rows], dtype=np.float32)


def feature_names(rows, feature_set):
    names = sorted({k for r in rows for k in r["features"]})
    net = {k for r in rows for k in r["networkFeatures"]}
    beh = {k for r in rows for k in r["behaviorFeatures"]}
    ref = {k for r in rows for k in r["referralFeatures"]}
    drop = {
        "base": net | beh | ref,
        "referral": net | beh,
        "network": beh,
        "behavior": set(),
    }[feature_set]
    return [n for n in names if n not in drop]


def make_gbt():
    return lgb.LGBMClassifier(
        n_estimators=60, learning_rate=0.1, num_leaves=7, min_child_samples=5,
        subsample=0.8, subsample_freq=1, colsample_bytree=0.8, reg_lambda=1.0,
        class_weight="balanced", random_state=SEED, verbose=-1, n_jobs=1,
    )


def make_logreg():
    return make_pipeline(StandardScaler(), LogisticRegression(C=0.5, max_iter=2000, class_weight="balanced"))


MODELS = {"gbt": make_gbt, "logreg": make_logreg}


def fit_predict(factory, X_train, y_train, X_test, classes):
    """Probabilities over the global class list, zero for classes absent from training."""
    out = np.zeros((len(X_test), len(classes)))
    present = sorted(set(y_train))
    if len(present) == 1:
        out[:, classes.index(present[0])] = 1.0
        return out
    model = factory()
    model.fit(X_train, y_train)
    proba = model.predict_proba(X_test)
    for j, c in enumerate(model.classes_):
        out[:, classes.index(c)] = proba[:, j]
    return out


def baseline_prediction(row):
    b = row["baseline"]
    scores = b.get("scores") or {}
    conf = max(scores.values()) if scores else b["confidence"]
    return b["actorType"], conf


def ece(conf, correct, bins=10):
    conf, correct = np.asarray(conf), np.asarray(correct, dtype=float)
    if len(conf) == 0:
        return float("nan")
    total = 0.0
    edges = np.linspace(0, 1, bins + 1)
    for i in range(bins):
        lo = float(edges[i])
        hi = 1.0 if i == bins - 1 else float(edges[i + 1])
        m = (conf > lo) & (conf <= hi) if i > 0 else (conf >= lo) & (conf <= hi)
        if m.any():
            total += m.mean() * abs(correct[m].mean() - conf[m].mean())
    return total


def wilson(k, n, z=1.96):
    if n == 0:
        return (float("nan"), float("nan"))
    p = k / n
    d = 1 + z * z / n
    c = (p + z * z / (2 * n)) / d
    h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return (c - h, c + h)


def macro_f1(y_true, y_pred, classes):
    f1s = []
    for c in classes:
        tp = sum(1 for t, p in zip(y_true, y_pred) if t == c and p == c)
        fp = sum(1 for t, p in zip(y_true, y_pred) if t != c and p == c)
        fn = sum(1 for t, p in zip(y_true, y_pred) if t == c and p != c)
        if tp + fn == 0:
            continue
        f1s.append(0.0 if tp == 0 else 2 * tp / (2 * tp + fp + fn))
    return float(np.mean(f1s)) if f1s else float("nan")


def summarize(rows, preds, confs):
    """Metrics for one system over the scored rows."""
    y = [r["label"]["actorType"] for r in rows]
    n = len(rows)
    correct = [p == t for p, t in zip(preds, y)]
    cells = {r["cellId"] for r in rows}
    k = sum(correct)
    cell_ok = defaultdict(list)
    for r, c in zip(rows, correct):
        cell_ok[r["cellId"]].append(c)
    cell_k = sum(1 for v in cell_ok.values() if sum(v) * 2 > len(v))
    lo, hi = wilson(cell_k, len(cells))
    agent_rows = [i for i, t in enumerate(y) if t == "ai_agent"]
    human_rows = [i for i, t in enumerate(y) if t == "human_browser"]
    return {
        "events": n,
        "cells": len(cells),
        "accuracy": k / n if n else float("nan"),
        "cell_accuracy": cell_k / len(cells) if cells else float("nan"),
        "cell_accuracy_ci95": [lo, hi],
        "macro_f1": macro_f1(y, preds, sorted(set(y))),
        "ece": ece(confs, correct),
        "unknown_rate": sum(1 for p in preds if p == "unknown") / n if n else float("nan"),
        "agent_called_human": (sum(1 for i in agent_rows if preds[i] == "human_browser") / len(agent_rows)) if agent_rows else None,
        "human_called_nonhuman": (sum(1 for i in human_rows if preds[i] != "human_browser") / len(human_rows)) if human_rows else None,
    }


def cross_validate(rows, names, classes):
    """Leave-one-group-out validation. Return {system: (preds, confs)} aligned with rows."""
    groups = sorted({r["group"] for r in rows})
    if len(groups) < 2:
        raise ValueError("cross_validate requires at least two groups")
    X = matrix(rows, names)
    y = [r["label"]["actorType"] for r in rows]
    out = {m: ([None] * len(rows), [0.0] * len(rows)) for m in MODELS}
    for g in groups:
        test = [i for i, r in enumerate(rows) if r["group"] == g]
        train = [i for i, r in enumerate(rows) if r["group"] != g]
        for m, factory in MODELS.items():
            proba = fit_predict(factory, X[train], [y[i] for i in train], X[test], classes)
            for row_i, p in zip(test, proba):
                j = int(np.argmax(p))
                out[m][0][row_i] = classes[j]
                out[m][1][row_i] = float(p[j])
    return out


def breakdown(rows, systems, key):
    """Accuracy per value of key(row) for each system."""
    values = sorted({key(r) for r in rows})
    table = {}
    for v in values:
        idx = [i for i, r in enumerate(rows) if key(r) == v]
        entry = {"events": len(idx), "cells": len({rows[i]["cellId"] for i in idx})}
        for name, (preds, _) in systems.items():
            entry[name] = sum(1 for i in idx if preds[i] == rows[i]["label"]["actorType"]) / len(idx)
        table[v] = entry
    return table


def cpu_name():
    try:
        with open("/proc/cpuinfo") as f:
            for line in f:
                if line.startswith("model name"):
                    return line.split(":", 1)[1].strip()
    except OSError:
        pass
    return platform.processor() or platform.machine()


def latency(rows, names, classes):
    """Measure single-row latency of the final model, native and optionally as ONNX."""
    X = matrix(rows, names)
    y = [r["label"]["actorType"] for r in rows]
    model = make_gbt()
    model.fit(X, y)
    sample = X[:200]

    def time_calls(fn, n=1500):
        ts = []
        for i in range(n):
            t0 = time.perf_counter()
            fn(sample[i % len(sample)])
            ts.append((time.perf_counter() - t0) * 1000)
        ts.sort()
        return {"p50_ms": ts[len(ts) // 2], "p95_ms": ts[int(len(ts) * 0.95)]}

    native = time_calls(lambda x: model.predict_proba(x.reshape(1, -1)))
    os_mod = __import__("os")
    vcpu = len(os_mod.sched_getaffinity(0)) if hasattr(os_mod, "sched_getaffinity") else (os_mod.cpu_count() or 1)
    result = {
        "native": native,
        "features": len(names),
        "hardware": f"{cpu_name()}, {vcpu} vCPU, 1 thread, Python {platform.python_version()}",
    }
    try:
        import onnxruntime as ort
        from onnxmltools import convert_lightgbm
        from onnxmltools.convert.common.data_types import FloatTensorType
    except ImportError:
        result["onnx"] = None
        return result

    onx = convert_lightgbm(model, initial_types=[("input", FloatTensorType([None, X.shape[1]]))], zipmap=False, target_opset=15)
    so = ort.SessionOptions()
    so.intra_op_num_threads = 1
    sess = ort.InferenceSession(onx.SerializeToString(), so, providers=["CPUExecutionProvider"])
    onnx_t = time_calls(lambda x: sess.run(None, {"input": x.reshape(1, -1)}))
    a = model.predict_proba(sample[:50])
    b = np.array([sess.run(None, {"input": s.reshape(1, -1)})[1][0] for s in sample[:50]])
    result.update(
        {
            "onnx": onnx_t,
            "onnx_max_abs_diff": float(np.abs(a - b).max()),
            "onnx_bytes": len(onx.SerializeToString()),
        }
    )
    return result


def reliability(conf, correct, bins=5):
    conf, correct = np.asarray(conf), np.asarray(correct, dtype=float)
    out = []
    edges = np.linspace(0, 1, bins + 1)
    for i in range(bins):
        lo = float(edges[i])
        hi = 1.0 if i == bins - 1 else float(edges[i + 1])
        m = (conf > lo) & (conf <= hi) if i > 0 else (conf >= lo) & (conf <= hi)
        if m.any():
            out.append({"range": f"{lo:.1f} to {hi:.1f}", "events": int(m.sum()), "mean_confidence": float(conf[m].mean()), "accuracy": float(correct[m].mean())})
    return out


def load_predictions(paths):
    """Return {model: {"meta": ..., "preds": {(runId, visitId, view): (class, confidence, latency_ms)}}}."""
    out = {}
    for path in paths:
        meta, preds = None, {}
        with open(path) as f:
            for line in f:
                d = json.loads(line)
                if d["type"] == "meta":
                    meta = d
                else:
                    top = max(d["probs"], key=d["probs"].get)
                    preds[(d["runId"], d["visitId"], d["view"])] = (top, d["probs"][top], d["latency_ms"])
        if meta is None:
            raise ValueError(f"Missing meta line in {path}")
        name = meta["model"] + (" (reversed options)" if meta["order"][0] != "human_browser" else "")
        if name in out:
            raise ValueError(f"Duplicate prediction model key: {name}")
        out[name] = {"meta": meta, "preds": preds}
    return out


def evaluate_open_models(open_rows, view, models):
    """Each model on the rows it answered, next to the current classifier on the same rows."""
    res = {}
    for name, m in models.items():
        idx = [i for i, r in enumerate(open_rows) if (r["runId"], r["visitId"], r["view"]) in m["preds"]]
        if not idx:
            continue
        sub = [open_rows[i] for i in idx]
        got = [m["preds"][(r["runId"], r["visitId"], r["view"])] for r in sub]
        lat = sorted(g[2] for g in got)
        res[name] = {
            "model": summarize(sub, [g[0] for g in got], [g[1] for g in got]),
            "baseline": summarize(sub, [baseline_prediction(r)[0] for r in sub], [baseline_prediction(r)[1] for r in sub]),
            "p50_ms": lat[len(lat) // 2],
            "p95_ms": lat[int(len(lat) * 0.95)],
            "hardware": ("hosted API" if "internet" in m["meta"].get("latency", "") else (m["meta"]["hardware"].get("gpu_name") or m["meta"]["hardware"]["kind"])),
            "revision": m["meta"].get("revision"),
        }
    return res


def run(rows_all, models=None):
    result = {"views": {}, "excluded_hard": {}, "provenances": sorted({r.get("provenance") or "unknown" for r in rows_all})}
    for view in VIEWS:
        rows = [r for r in rows_all if r["view"] == view]
        if not rows:
            continue
        open_rows = [r for r in rows if not r["baseline"]["hard"]]
        result["excluded_hard"][view] = len(rows) - len(open_rows)
        classes = sorted({r["label"]["actorType"] for r in open_rows})
        base_preds = [baseline_prediction(r)[0] for r in open_rows]
        base_conf = [baseline_prediction(r)[1] for r in open_rows]
        v = {"classes": classes, "sets": {}}
        v["baseline"] = summarize(open_rows, base_preds, base_conf)
        if models:
            v["open_models"] = evaluate_open_models(open_rows, view, models)
        for fs in FEATURE_SETS:
            names = feature_names(open_rows, fs)
            cv = cross_validate(open_rows, names, classes)
            entry = {"features": len(names), "systems": {}, "breakdowns": {}}
            for m, (preds, confs) in cv.items():
                entry["systems"][m] = summarize(open_rows, preds, confs)
            systems = {"baseline": (base_preds, base_conf), **cv}
            entry["breakdowns"]["mode"] = breakdown(open_rows, systems, lambda r: r["label"]["mode"])
            entry["breakdowns"]["platform"] = breakdown(open_rows, systems, lambda r: r["label"]["platform"])
            entry["breakdowns"]["provenance"] = breakdown(open_rows, systems, lambda r: r["provenance"] + ("+stealth" if r.get("browserVariant") == "stealth" else ""))
            gp, gc = cv["gbt"]
            miss = defaultdict(lambda: [0, 0, defaultdict(int)])
            for i, r in enumerate(open_rows):
                m = miss[r["cellId"]]
                m[1] += 1
                if gp[i] != r["label"]["actorType"]:
                    m[0] += 1
                    m[2][gp[i]] += 1
            entry["gbt_missed_cells"] = sorted(
                ({"cell": c, "label": next(r["label"]["actorType"] for r in open_rows if r["cellId"] == c), "missed": m[0], "events": m[1], "predicted": max(m[2], key=m[2].get)} for c, m in miss.items() if m[0] * 2 > m[1]),
                key=lambda d: d["cell"],
            )
            entry["reliability_gbt"] = reliability(gc, [p == r["label"]["actorType"] for p, r in zip(gp, open_rows)])
            # Hybrid on every row of the view: hard rows keep the classifier's answer.
            lookup = {id(r): (gp[i]) for i, r in enumerate(open_rows)}
            hy = [lookup[id(r)] if id(r) in lookup else r["baseline"]["actorType"] for r in rows]
            entry["hybrid_accuracy"] = sum(1 for p, r in zip(hy, rows) if p == r["label"]["actorType"]) / len(rows)
            entry["baseline_accuracy_all"] = sum(1 for r in rows if r["baseline"]["actorType"] == r["label"]["actorType"]) / len(rows)
            v["sets"][fs] = entry
        result["views"][view] = v
    comb = [r for r in rows_all if r["view"] == "combined" and not r["baseline"]["hard"]]
    if comb:
        names = feature_names(comb, "base")
        result["latency"] = latency(comb, names, sorted({r["label"]["actorType"] for r in comb}))
    return result


def pct(x):
    return "n/a" if x is None or (isinstance(x, float) and math.isnan(x)) else f"{x * 100:.1f}%"


def render(res, src):
    L = []
    w = L.append
    w("# Decision-model pilot report\n")
    w(f"Input: `{src}`. Leave-one-group-out: each fold holds out one vendor, one human platform or one script cell.\n")
    provs = sorted(res.get("provenances") or [])
    if "real_agent" in provs:
        w(f"Provenance in this input: {', '.join(provs)}. Real-agent rows are few; simulated and driven-browser rows use synthetic network facts (DEC-011). Read the provenance breakdown before any total.\n")
    else:
        w(f"Provenance in this input: {', '.join(provs) or 'unknown'}. No real-agent rows: data is synthetic, with synthetic network facts (DEC-011). Read every number as a check of the pipeline, not as accuracy on real traffic.\n")
    for view, v in res["views"].items():
        b = v["baseline"]
        w(f"## View: {view}\n")
        w(f"Scored rows: {b['events']} events from {b['cells']} cells (rows settled by hard evidence, left out: {res['excluded_hard'][view]}). Classes present: {', '.join(v['classes'])}.\n")
        for fs, e in v["sets"].items():
            w(f"### Features: {fs} ({e['features']} features)\n")
            w("| System | Accuracy | Cell accuracy (95% CI) | Macro-F1 | ECE | Unknown | Agent called human | Human called non-human |")
            w("| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
            rowsx = [("Evidence scoring (current)", b)] + [(n, s) for n, s in e["systems"].items()]
            for name, s in rowsx:
                ci = s["cell_accuracy_ci95"]
                w(f"| {name} | {pct(s['accuracy'])} | {pct(s['cell_accuracy'])} ({pct(ci[0])} to {pct(ci[1])}) | {pct(s['macro_f1'])} | {s['ece']:.3f} | {pct(s['unknown_rate'])} | {pct(s['agent_called_human'])} | {pct(s['human_called_nonhuman'])} |")
            w(f"\nWhole view with hard evidence kept: current classifier {pct(e['baseline_accuracy_all'])}, hybrid with gbt {pct(e['hybrid_accuracy'])}.\n")
            for key in ("mode", "platform", "provenance"):
                w(f"Accuracy by {key}:\n")
                w("| Value | Events | Cells | Current | gbt | logreg |")
                w("| :--- | ---: | ---: | ---: | ---: | ---: |")
                for val, t in e["breakdowns"][key].items():
                    w(f"| {val} | {t['events']} | {t['cells']} | {pct(t['baseline'])} | {pct(t['gbt'])} | {pct(t['logreg'])} |")
                w("")
            if e["gbt_missed_cells"]:
                w(f"Cells where gbt is wrong on most events ({len(e['gbt_missed_cells'])}):\n")
                w("| Cell | True label | gbt says | Wrong events |")
                w("| :--- | :--- | :--- | ---: |")
                for d in e["gbt_missed_cells"]:
                    w(f"| {d['cell']} | {d['label']} | {d['predicted']} | {d['missed']} of {d['events']} |")
                w("")
            w("gbt reliability (predicted-class probability against how often it was right):\n")
            w("| Probability range | Events | Mean probability | Accuracy |")
            w("| :--- | ---: | ---: | ---: |")
            for rb in e["reliability_gbt"]:
                w(f"| {rb['range']} | {rb['events']} | {rb['mean_confidence']:.2f} | {pct(rb['accuracy'])} |")
            w("")
    for view, v in res["views"].items():
        om = v.get("open_models")
        if not om:
            continue
        w(f"## Decision models, zero-shot ({view} view)\n")
        w("Each model answers one `choice` question per request with the options in a fixed order. No fine-tuning. Latency is client side, one request at a time after warm-up. For a local model it is on the GPU shown and includes the local HTTP hop. For a hosted API it includes the internet round trip from the machine that ran it. Compared with evidence scoring on the same rows.\n")
        w("| Model | Run on | Events | Accuracy | Macro-F1 | ECE | Agent called human | Human called non-human | p50 | p95 |")
        w("| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
        first = next(iter(om.values()))
        b = first["baseline"]
        w(f"| Evidence scoring (same rows) | n/a | {b['events']} | {pct(b['accuracy'])} | {pct(b['macro_f1'])} | {b['ece']:.3f} | {pct(b['agent_called_human'])} | {pct(b['human_called_nonhuman'])} | n/a | n/a |")
        for name, e in om.items():
            m = e["model"]
            w(f"| {name} | {e['hardware']} | {m['events']} | {pct(m['accuracy'])} | {pct(m['macro_f1'])} | {m['ece']:.3f} | {pct(m['agent_called_human'])} | {pct(m['human_called_nonhuman'])} | {e['p50_ms']:.0f} ms | {e['p95_ms']:.0f} ms |")
        w("")
    lat = res.get("latency")
    if lat:
        w("## Latency (single row, gbt, combined view, base features)\n")
        w(f"Hardware: {lat['hardware']}. {lat['features']} features. ONNX file {lat['onnx_bytes'] / 1024:.0f} KB. Largest probability difference between the two runtimes: {lat['onnx_max_abs_diff']:.2e}.\n")
        w("| Runtime | p50 | p95 |")
        w("| :--- | ---: | ---: |")
        w(f"| LightGBM native (Python) | {lat['native']['p50_ms']:.3f} ms | {lat['native']['p95_ms']:.3f} ms |")
        w(f"| ONNX Runtime (Python, 1 thread) | {lat['onnx']['p50_ms']:.3f} ms | {lat['onnx']['p95_ms']:.3f} ms |")
        w("")
    return "\n".join(L)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--rows", default="data/pilot/rows.jsonl")
    ap.add_argument("--out", default="data/pilot/report.md")
    ap.add_argument("--json", default="data/pilot/results.json")
    ap.add_argument("--predictions", nargs="*", default=[], help="prediction files written by run_model.py")
    a = ap.parse_args()
    res = run(load(a.rows), load_predictions(a.predictions) if a.predictions else None)
    with open(a.json, "w") as f:
        json.dump(res, f, indent=1)
    with open(a.out, "w") as f:
        f.write(render(res, a.rows))
    print(f"Wrote {a.out} and {a.json}")


if __name__ == "__main__":
    main()
