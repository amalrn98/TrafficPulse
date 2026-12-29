#!/usr/bin/env python3
"""Train the gradient-boosted tree decision model and write it as a file the dashboard
server evaluates in Node (`trafficpulse.tree-model/1`, read by the classifier's tree-model.ts).

Input:  data/pilot/rows.jsonl (`npm run harness -- pilot-export ...`)
Output: a JSON model file with the classes, the feature names in order, the trees from
        LightGBM's dump_model(), where the training data came from, and parity samples
        (feature vectors with LightGBM's own probabilities) that the Node tests check against.

Only open rows (not settled by the fast path) are used, as in evaluate.py. Real-agent rows are
used only with --include-real, because a model file trained on them carries information about
the owner's own visits (DEC-022 keeps those rows local; a model file trained on them must stay
local too).

The model is trained on every open row of one view. Its accuracy is what evaluate.py reports
for the same settings with whole groups held out, not a number measured on this file.

With --calibrate isotonic (default) or sigmoid, a calibration is fitted on out-of-fold
probabilities with whole groups held out, and its effect is measured one level further out
(see calibration.py). The file records the expected calibration error before and after.
"""
import argparse
import hashlib
import json
from collections import Counter
from datetime import datetime, timezone

import numpy as np

import calibration
from evaluate import FEATURE_SETS, ece, feature_names, fit_predict, load, make_gbt, matrix

SCHEMA = "trafficpulse.tree-model/1"


def simplify(node):
    """Keeps only what the evaluator needs from a dump_model() node."""
    if "leaf_value" in node:
        return {"leaf": float(node["leaf_value"])}
    if node.get("decision_type") != "<=":
        raise SystemExit(f"unsupported split type {node.get('decision_type')!r} (categorical features are not used)")
    return {
        "f": int(node["split_feature"]),
        "t": float(node["threshold"]),
        "dl": bool(node.get("default_left", True)),
        "m": node.get("missing_type", "None"),
        "l": simplify(node["left_child"]),
        "r": simplify(node["right_child"]),
    }


def fit_calibration(method, rows, X, y, classes):
    """Fit out-of-fold probabilities with whole groups held out, then fit a calibrator."""
    groups = sorted({r["group"] for r in rows})
    if len(groups) < 2:
        raise ValueError("fit_calibration requires at least two groups")
    oof = np.zeros((len(rows), len(classes)))
    for g in groups:
        test = [i for i, r in enumerate(rows) if r["group"] == g]
        train = [i for i, r in enumerate(rows) if r["group"] != g]
        oof[test] = fit_predict(make_gbt, X[train], [y[i] for i in train], X[test], classes)
    cal_oof = np.zeros_like(oof)
    for g in groups:
        test = [i for i, r in enumerate(rows) if r["group"] == g]
        train = [i for i, r in enumerate(rows) if r["group"] != g]
        c = calibration.fit(method, oof[train], [y[i] for i in train], classes)
        cal_oof[test] = calibration.apply(c, oof[test])

    onehot = np.array([[1.0 if t == c else 0.0 for c in classes] for t in y])

    def stats(p):
        pred = [classes[int(j)] for j in np.argmax(p, axis=1)]
        correct = [a == b for a, b in zip(pred, y)]
        top = np.max(p, axis=1)
        brier = float(np.mean(np.sum((p - onehot) ** 2, axis=1)))
        return float(np.mean(correct)), float(ece(top, correct)), brier, float(np.std(top))

    acc_raw, ece_raw, brier_raw, _ = stats(oof)
    acc_cal, ece_cal, brier_cal, spread = stats(cal_oof)
    base_rate = max(np.mean(onehot, axis=0))
    cal = calibration.fit(method, oof, y, classes)
    cal["measured"] = {
        "rows": len(rows),
        "groups": len(groups),
        "eceRaw": ece_raw,
        "eceCalibrated": ece_cal,
        "accuracyRaw": acc_raw,
        "accuracyCalibrated": acc_cal,
        "brierRaw": brier_raw,
        "brierCalibrated": brier_cal,
        "majorityRate": float(base_rate),
        # Standard deviation of the calibrated top probability. Near zero means it learned the base rate.
        "spread": spread,
        "synthetic": not any(r.get("provenance") == "real_agent" for r in rows),
        "note": "Measured with whole groups held out for the model and for the calibrator.",
    }
    return cal


def _file_sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--rows", default="data/pilot/rows.jsonl")
    ap.add_argument("--out", default="data/pilot/tree-model.json")
    ap.add_argument("--view", default="combined", choices=["combined", "middleware", "sensor"])
    ap.add_argument("--feature-set", default="base", choices=FEATURE_SETS)
    ap.add_argument("--include-real", action="store_true", help="also train on real_agent rows (keep the file local)")
    ap.add_argument("--calibrate", default="isotonic", choices=["isotonic", "sigmoid", "none"])
    a = ap.parse_args()

    rows = [r for r in load(a.rows) if r["view"] == a.view and not r["baseline"]["hard"]]
    if not a.include_real:
        rows = [r for r in rows if r.get("provenance") != "real_agent"]
    if not rows:
        raise SystemExit("no open rows to train on")
    names = feature_names(rows, a.feature_set)
    X = matrix(rows, names)
    y = [r["label"]["actorType"] for r in rows]
    model = make_gbt()
    model.fit(X, y)
    classes = [str(c) for c in model.classes_]
    dump = model.booster_.dump_model()
    if dump.get("num_class", 1) != len(classes) and len(classes) > 2:
        raise SystemExit("class count mismatch")
    objective = dump.get("objective", "").split(" ")[0]
    if objective not in {"binary", "multiclass"}:
        raise SystemExit(f"unsupported objective: {objective}")
    trees = [simplify(t["tree_structure"]) for t in dump["tree_info"]]

    cal = None
    if a.calibrate != "none":
        cal = fit_calibration(a.calibrate, rows, X, y, classes)

    rng = np.random.default_rng(7)
    idx = rng.choice(len(rows), size=min(40, len(rows)), replace=False)
    proba = model.predict_proba(X[idx])
    parity = [{"x": [float(v) for v in X[i]], "p": [float(v) for v in proba[k]]} for k, i in enumerate(idx)]
    if cal is not None:
        pc = calibration.apply(cal, proba)
        for k, entry in enumerate(parity):
            entry["pc"] = [float(v) for v in pc[k]]

    provenance = Counter(r.get("provenance") or "unknown" for r in rows)
    out = {
        "schema": SCHEMA,
        "name": f"gbt-{a.view}-{a.feature_set}",
        "createdAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "classes": classes,
        "featureNames": names,
        "objective": objective,
        "numClass": len(classes),
        "trees": trees,
        "training": {
            "view": a.view,
            "featureSet": a.feature_set,
            "rows": len(rows),
            "provenance": dict(provenance),
            "synthetic": "real_agent" not in provenance,
            "rowsSha256": _file_sha256(a.rows),
            "params": model.get_params(),
        },
        "parity": parity,
    }
    if cal is not None:
        out["calibration"] = cal
    with open(a.out, "w") as f:
        json.dump(out, f, separators=(",", ":"), default=str)
    print(f"Wrote {a.out}: {len(trees)} trees, {len(names)} features, classes {classes}, {len(rows)} rows ({dict(provenance)})")
    if cal is not None:
        m = cal["measured"]
        print(f"Calibration ({cal['method']}, {m['groups']} groups held out): ECE {m['eceRaw']:.3f} before, {m['eceCalibrated']:.3f} after. "
              f"Accuracy {m['accuracyRaw']:.3f} before, {m['accuracyCalibrated']:.3f} after (majority class {m['majorityRate']:.3f}). "
              f"Brier {m['brierRaw']:.3f} before, {m['brierCalibrated']:.3f} after. Spread {m['spread']:.3f}")
        if m["spread"] < 0.02:
            print("Warning: the calibrated probabilities are almost constant. The held-out model does not separate the classes, "
                  "so the calibration only learned the base rate. Do not use these probabilities as confidence.")


if __name__ == "__main__":
    main()
