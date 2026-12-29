/**
 * Gradient-boosted tree evaluation in plain TypeScript (Layer 4, DEC-039).
 *
 * The model file is written by `packages/harness/pilot/export_model.py` from a LightGBM
 * model (`trafficpulse.tree-model/1`). Evaluating the trees here needs no native module, so it
 * runs on the Alpine Docker image, where ONNX Runtime's Node package has no build. The tests
 * check the probabilities against LightGBM's own on the parity samples stored in the file.
 */

import { Calibrator, CalibrationFile } from './calibration';

export const TREE_MODEL_SCHEMA = 'trafficpulse.tree-model/1';

/** A split node: feature index, threshold, default direction for missing values, children. */
export interface TreeSplit {
  f: number;
  t: number;
  /** Missing values go left when true. */
  dl: boolean;
  /** LightGBM missing type: 'None', 'Zero' (0 counts as missing) or 'NaN'. */
  m: 'None' | 'Zero' | 'NaN';
  l: TreeNode;
  r: TreeNode;
}
export interface TreeLeaf {
  leaf: number;
}
export type TreeNode = TreeSplit | TreeLeaf;

export interface TreeModelFile {
  schema: typeof TREE_MODEL_SCHEMA;
  name: string;
  createdAt?: string;
  classes: string[];
  featureNames: string[];
  /** 'binary' (one tree per round, sigmoid) or 'multiclass' (one tree per class per round, softmax). */
  objective: 'binary' | 'multiclass';
  numClass: number;
  trees: TreeNode[];
  training?: { view?: string; featureSet?: string; rows?: number; provenance?: Record<string, number>; synthetic?: boolean };
  /** Feature vectors with the training library's probabilities (`p`) and, with a calibration, the calibrated ones (`pc`), for parity tests. */
  parity?: Array<{ x: number[]; p: number[]; pc?: number[] }>;
  /** Optional calibration fitted on held-out rows (see calibration.ts). */
  calibration?: CalibrationFile;
}

const ZERO_THRESHOLD = 1e-35;
const MAX_DEPTH = 64;

function isLeaf(n: TreeNode): n is TreeLeaf {
  return (n as TreeLeaf).leaf !== undefined;
}

/** LightGBM's numerical decision, including how it treats missing values. */
function goLeft(node: TreeSplit, x: number): boolean {
  if (node.m === 'NaN' && Number.isNaN(x)) return node.dl;
  if (node.m === 'Zero' && (Number.isNaN(x) || Math.abs(x) <= ZERO_THRESHOLD)) return node.dl;
  const v = Number.isNaN(x) ? 0 : x;
  return v <= node.t;
}

function leafValue(tree: TreeNode, x: Float64Array): number {
  let n = tree;
  for (let depth = 0; depth < MAX_DEPTH && !isLeaf(n); depth++) {
    const s = n as TreeSplit;
    n = goLeft(s, x[s.f] ?? 0) ? s.l : s.r;
  }
  if (!isLeaf(n)) throw new Error('tree-model: tree deeper than allowed');
  return n.leaf;
}

export class TreeModel {
  readonly name: string;
  readonly classes: string[];
  readonly featureNames: string[];
  readonly calibrator?: Calibrator;
  private readonly index: Map<string, number>;

  constructor(readonly file: TreeModelFile) {
    validateTreeModel(file);
    this.name = file.name;
    this.classes = file.classes;
    this.featureNames = file.featureNames;
    this.index = new Map(file.featureNames.map((n, i) => [n, i]));
    if (file.calibration) {
      if (file.calibration.classes?.join('|') !== file.classes.join('|')) throw new Error('tree-model: calibration classes do not match the model');
      this.calibrator = new Calibrator(file.calibration);
    }
  }

  /** Feature vector in model order. Features the model does not know are ignored. Missing ones read as 0. */
  vector(features: Record<string, number>): Float64Array {
    const x = new Float64Array(this.featureNames.length);
    for (const [name, v] of Object.entries(features)) {
      const i = this.index.get(name);
      if (i !== undefined) x[i] = Number.isFinite(v) ? v : 0;
    }
    return x;
  }

  /** Raw margins per output (one for binary, one per class for multiclass). */
  rawScores(x: Float64Array): number[] {
    const k = this.file.objective === 'binary' ? 1 : this.file.numClass;
    const out = new Array<number>(k).fill(0);
    this.file.trees.forEach((t, i) => {
      out[i % k] += leafValue(t, x);
    });
    return out;
  }

  /** Probabilities in the order of `classes`. */
  predictVector(x: Float64Array): number[] {
    const raw = this.rawScores(x);
    if (this.file.objective === 'binary') {
      const p1 = 1 / (1 + Math.exp(-raw[0]));
      return [1 - p1, p1];
    }
    const max = Math.max(...raw);
    const exps = raw.map((r) => Math.exp(r - max));
    const sum = exps.reduce((a, b) => a + b, 0);
    return exps.map((e) => e / sum);
  }

  /** Calibrated probabilities in the order of `classes`. The raw ones when the file has no calibration. */
  predictCalibratedVector(x: Float64Array): number[] {
    const p = this.predictVector(x);
    return this.calibrator ? this.calibrator.apply(p) : p;
  }

  /** Probabilities by class name, calibrated when `calibrated` is true and the file has a calibration. */
  predict(features: Record<string, number>, calibrated = false): Record<string, number> {
    const x = this.vector(features);
    const p = calibrated ? this.predictCalibratedVector(x) : this.predictVector(x);
    const out: Record<string, number> = {};
    this.classes.forEach((c, i) => (out[c] = p[i]));
    return out;
  }
}

export function validateTreeModel(f: TreeModelFile): void {
  if (!f || f.schema !== TREE_MODEL_SCHEMA) throw new Error(`tree-model: expected schema ${TREE_MODEL_SCHEMA}`);
  if (!Array.isArray(f.classes) || f.classes.length < 2) throw new Error('tree-model: needs at least two classes');
  if (!Array.isArray(f.featureNames) || f.featureNames.length === 0) throw new Error('tree-model: no features');
  if (f.objective !== 'binary' && f.objective !== 'multiclass') throw new Error(`tree-model: unsupported objective ${String(f.objective)}`);
  if (f.objective === 'binary' && f.classes.length !== 2) throw new Error('tree-model: binary model needs two classes');
  if (f.objective === 'multiclass' && f.numClass !== f.classes.length) throw new Error('tree-model: class count mismatch');
  if (!Array.isArray(f.trees) || f.trees.length === 0) throw new Error('tree-model: no trees');
  if (f.objective === 'multiclass' && f.trees.length % f.numClass !== 0) throw new Error('tree-model: tree count is not a multiple of the class count');
  const check = (n: TreeNode, depth: number): void => {
    if (depth >= MAX_DEPTH) throw new Error('tree-model: tree too deep');
    if (isLeaf(n)) {
      if (!Number.isFinite(n.leaf)) throw new Error('tree-model: bad leaf');
      return;
    }
    const s = n as TreeSplit;
    if (!Number.isInteger(s.f) || s.f < 0 || s.f >= f.featureNames.length) throw new Error('tree-model: split on an unknown feature');
    if (typeof s.t !== 'number' || Number.isNaN(s.t)) throw new Error('tree-model: bad threshold');
    if (!s.l || !s.r) throw new Error('tree-model: split without two children');
    check(s.l, depth + 1);
    check(s.r, depth + 1);
  };
  f.trees.forEach((t) => check(t, 0));
}
