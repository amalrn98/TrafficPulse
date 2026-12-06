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
"""
import argparse
import hashlib
import json
from collections import Counter
from datetime import datetime, timezone

import numpy as np

from evaluate import FEATURE_SETS, feature_names, load, make_gbt, matrix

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


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--rows", default="data/pilot/rows.jsonl")
    ap.add_argument("--out", default="data/pilot/tree-model.json")
    ap.add_argument("--view", default="combined", choices=["combined", "middleware", "sensor"])
    ap.add_argument("--feature-set", default="base", choices=FEATURE_SETS)
    ap.add_argument("--include-real", action="store_true", help="also train on real_agent rows (the file must then stay local)")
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
    objective = dump.get("objective", "")
    trees = [simplify(t["tree_structure"]) for t in dump["tree_info"]]

    rng = np.random.default_rng(7)
    idx = rng.choice(len(rows), size=min(40, len(rows)), replace=False)
    proba = model.predict_proba(X[idx])
    parity = [{"x": [float(v) for v in X[i]], "p": [float(v) for v in proba[k]]} for k, i in enumerate(idx)]

    provenance = Counter(r.get("provenance") or "unknown" for r in rows)
    out = {
        "schema": SCHEMA,
        "name": f"gbt-{a.view}-{a.feature_set}",
        "createdAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "classes": classes,
        "featureNames": names,
        "objective": objective.split(" ")[0],
        "numClass": len(classes),
        "trees": trees,
        "training": {
            "view": a.view,
            "featureSet": a.feature_set,
            "rows": len(rows),
            "provenance": dict(provenance),
            "synthetic": "real_agent" not in provenance,
            "rowsSha256": hashlib.sha256(open(a.rows, "rb").read()).hexdigest(),
            "params": model.get_params(),
        },
        "parity": parity,
    }
    with open(a.out, "w") as f:
        json.dump(out, f, separators=(",", ":"), default=str)
    print(f"Wrote {a.out}: {len(trees)} trees, {len(names)} features, classes {classes}, {len(rows)} rows ({dict(provenance)})")


if __name__ == "__main__":
    main()
