"""Calibration for exported decision models (`trafficpulse.calibration/1`).

The calibration is fitted on out-of-fold probabilities: each group (vendor, human platform,
script cell) is scored by a model trained without it, as in evaluate.py. Its effect is measured
one level further out: each group's calibrated probabilities come from a calibrator fitted on
the other groups' out-of-fold probabilities. The calibrator in the file is then fitted on all
out-of-fold probabilities.

The file format mirrors the evaluator in packages/classifier/src/decision/calibration.ts:
- isotonic: per class, thresholds x and values y, linear interpolation, clipped at both ends
  (sklearn IsotonicRegression with out_of_bounds="clip").
- sigmoid: per class, p' = 1 / (1 + exp(-(a * p + b))).
A binary model calibrates only the positive class (classes[1]) and sets the other to 1 - p,
as sklearn does. A multiclass model calibrates each class and divides by the sum (uniform if
the sum is zero).
"""
import numpy as np
from sklearn.isotonic import IsotonicRegression
from sklearn.linear_model import LogisticRegression

SCHEMA = "trafficpulse.calibration/1"


def _fit_one(method, p, target):
    if method == "isotonic":
        iso = IsotonicRegression(out_of_bounds="clip", y_min=0.0, y_max=1.0)
        iso.fit(p, target)
        return {"x": [float(v) for v in iso.X_thresholds_], "y": [float(v) for v in iso.y_thresholds_]}
    if len(set(target)) < 2:
        # A constant target: a flat sigmoid at that value.
        v = float(np.clip(np.mean(target), 1e-6, 1 - 1e-6))
        return {"a": 0.0, "b": float(np.log(v / (1 - v)))}
    lr = LogisticRegression(C=1e6, max_iter=1000)
    lr.fit(np.asarray(p).reshape(-1, 1), target)
    return {"a": float(lr.coef_[0][0]), "b": float(lr.intercept_[0])}


def calibrated_classes(classes):
    return [classes[1]] if len(classes) == 2 else list(classes)


def fit(method, proba, y, classes):
    """proba: (n, k) out-of-fold probabilities in class order; y: true class names."""
    per_class = {}
    for c in calibrated_classes(classes):
        j = classes.index(c)
        target = np.array([1.0 if t == c else 0.0 for t in y])
        per_class[c] = _fit_one(method, proba[:, j], target)
    return {"schema": SCHEMA, "method": method, "classes": list(classes), "perClass": per_class}


def _apply_one(method, params, p):
    if method == "isotonic":
        return np.interp(p, params["x"], params["y"])
    return 1.0 / (1.0 + np.exp(-(params["a"] * p + params["b"])))


def apply(cal, proba):
    classes = cal["classes"]
    method = cal["method"]
    proba = np.asarray(proba, dtype=float)
    if len(classes) == 2:
        p1 = _apply_one(method, cal["perClass"][classes[1]], proba[:, 1])
        return np.stack([1.0 - p1, p1], axis=1)
    out = np.stack([_apply_one(method, cal["perClass"][c], proba[:, j]) for j, c in enumerate(classes)], axis=1)
    s = out.sum(axis=1, keepdims=True)
    k = len(classes)
    return np.where(s > 0, out / np.where(s > 0, s, 1.0), 1.0 / k)
