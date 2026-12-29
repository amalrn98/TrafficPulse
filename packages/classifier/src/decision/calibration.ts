/**
 * Calibration of decision-model probabilities (`trafficpulse.calibration/1`, DEC-040).
 *
 * Written by `packages/harness/pilot/export_model.py` (see pilot/calibration.py), fitted on
 * out-of-fold probabilities with whole groups held out. The tests compare this evaluator with
 * the Python one on the parity samples in the model file.
 *
 * - isotonic: per class, thresholds `x` and values `y`. Linear interpolation, clipped at both ends.
 * - sigmoid: per class, p' = 1 / (1 + exp(-(a * p + b))).
 * A two-class calibration adjusts only `classes[1]` and sets the other to 1 - p. With more
 * classes each one is adjusted and the result divided by the sum (uniform if the sum is zero).
 */

export const CALIBRATION_SCHEMA = 'trafficpulse.calibration/1';

export interface IsotonicParams {
  x: number[];
  y: number[];
}
export interface SigmoidParams {
  a: number;
  b: number;
}

export interface CalibrationMeasured {
  rows: number;
  groups: number;
  eceRaw: number;
  eceCalibrated: number;
  accuracyRaw?: number;
  accuracyCalibrated?: number;
  brierRaw?: number;
  brierCalibrated?: number;
  majorityRate?: number;
  /** Standard deviation of the calibrated top probability on held-out rows. */
  spread?: number;
  synthetic?: boolean;
}

export interface CalibrationFile {
  schema: typeof CALIBRATION_SCHEMA;
  method: 'isotonic' | 'sigmoid';
  classes: string[];
  perClass: Record<string, IsotonicParams | SigmoidParams>;
  measured?: CalibrationMeasured;
}

/** Below this spread the calibration has learned little more than the base rate. */
export const MIN_CALIBRATION_SPREAD = 0.02;

function interp(p: number, xs: number[], ys: number[]): number {
  if (!Number.isFinite(p)) throw new Error('calibration: probability must be finite');
  if (p <= xs[0]) return ys[0];
  const last = xs.length - 1;
  if (p >= xs[last]) return ys[last];
  let lo = 0;
  let hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= p) lo = mid;
    else hi = mid;
  }
  const span = xs[hi] - xs[lo];
  if (span <= 0) return ys[hi];
  return ys[lo] + ((p - xs[lo]) / span) * (ys[hi] - ys[lo]);
}

export class Calibrator {
  constructor(readonly file: CalibrationFile) {
    validateCalibration(file);
  }

  private one(cls: string, p: number): number {
    const params = this.file.perClass[cls];
    if (this.file.method === 'isotonic') {
      const iso = params as IsotonicParams;
      return interp(p, iso.x, iso.y);
    }
    const sig = params as SigmoidParams;
    return 1 / (1 + Math.exp(-(sig.a * p + sig.b)));
  }

  /** Calibrated probabilities, in the order of `classes`. */
  apply(p: number[]): number[] {
    const classes = this.file.classes;
    if (p.length !== classes.length) throw new Error('calibration: class count does not match the model');
    if (classes.length === 2) {
      const p1 = this.one(classes[1], p[1]);
      return [1 - p1, p1];
    }
    const out = classes.map((c, i) => this.one(c, p[i]));
    const sum = out.reduce((a, b) => a + b, 0);
    return sum > 0 ? out.map((v) => v / sum) : out.map(() => 1 / classes.length);
  }

  /** True when the held-out measurement shows the calibration separates the classes at all. */
  get informative(): boolean {
    const s = this.file.measured?.spread;
    return s === undefined || s >= MIN_CALIBRATION_SPREAD;
  }
}

export function validateCalibration(f: CalibrationFile): void {
  if (!f || f.schema !== CALIBRATION_SCHEMA) throw new Error(`calibration: expected schema ${CALIBRATION_SCHEMA}`);
  if (f.method !== 'isotonic' && f.method !== 'sigmoid') throw new Error(`calibration: unsupported method ${String(f.method)}`);
  if (!Array.isArray(f.classes) || f.classes.length < 2) throw new Error('calibration: needs at least two classes');
  const needed = f.classes.length === 2 ? [f.classes[1]] : f.classes;
  for (const c of needed) {
    const params = f.perClass?.[c];
    if (!params) throw new Error(`calibration: no parameters for ${c}`);
    if (f.method === 'isotonic') {
      const { x, y } = params as IsotonicParams;
      if (!Array.isArray(x) || !Array.isArray(y) || x.length === 0 || x.length !== y.length) throw new Error(`calibration: bad isotonic table for ${c}`);
      for (let i = 0; i < x.length; i++) {
        if (!Number.isFinite(x[i]) || !Number.isFinite(y[i]) || y[i] < 0 || y[i] > 1) throw new Error(`calibration: bad isotonic value for ${c}`);
        if (i > 0 && x[i] < x[i - 1]) throw new Error(`calibration: isotonic thresholds out of order for ${c}`);
      }
    } else {
      const { a, b } = params as SigmoidParams;
      if (!Number.isFinite(a) || !Number.isFinite(b)) throw new Error(`calibration: bad sigmoid parameters for ${c}`);
    }
  }
}
