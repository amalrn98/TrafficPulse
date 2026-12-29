import { ScoredClass } from '../types';
import { EvidenceItem, PRIOR } from './evidence';

export const SCORED_CLASSES: ScoredClass[] = ['human_browser', 'ai_agent', 'automation_tool', 'ai_crawler', 'search_crawler'];

/** A label is only given when the top class reaches this share... */
export const LABEL_THRESHOLD = 0.6;
/** ...and leads the second class by at least this much. Otherwise the result is unknown. */
export const LABEL_MARGIN = 0.15;

export interface ScoreOutcome {
  /** Normalised heuristic scores (sum to 1). */
  scores: Record<ScoredClass, number>;
  top: ScoredClass;
  topScore: number;
  runnerUp: ScoredClass;
  runnerUpScore: number;
  /** True when the evidence is strong and clear enough to give a label. */
  decisive: boolean;
}

/**
 * Adds up evidence weights per class on top of the prior and normalises with softmax.
 * The result is a heuristic ranking, not a calibrated probability: calibration needs
 * labelled traffic (Phase 4).
 */
export function combineEvidence(items: EvidenceItem[]): ScoreOutcome {
  const raw: Record<ScoredClass, number> = { ...PRIOR };
  for (const item of items) {
    for (const [cls, w] of Object.entries(item.weights) as Array<[ScoredClass, number]>) {
      raw[cls] += w;
    }
  }

  const max = Math.max(...SCORED_CLASSES.map((c) => raw[c]));
  let sum = 0;
  const exp: Record<ScoredClass, number> = { ...raw };
  for (const c of SCORED_CLASSES) {
    exp[c] = Math.exp(raw[c] - max);
    sum += exp[c];
  }
  const scores = {} as Record<ScoredClass, number>;
  for (const c of SCORED_CLASSES) scores[c] = Math.round((exp[c] / sum) * 1000) / 1000;

  const ranked = [...SCORED_CLASSES].sort((a, b) => scores[b] - scores[a] || SCORED_CLASSES.indexOf(a) - SCORED_CLASSES.indexOf(b));
  const [top, runnerUp] = ranked;
  const decisive = scores[top] >= LABEL_THRESHOLD && scores[top] - scores[runnerUp] >= LABEL_MARGIN;
  return { scores, top, topScore: scores[top], runnerUp, runnerUpScore: scores[runnerUp], decisive };
}

/** The item that contributed most weight to a class (used to name the actor). */
export function strongestFor(items: EvidenceItem[], cls: ScoredClass): EvidenceItem | undefined {
  let best: EvidenceItem | undefined;
  let bestW = 0;
  for (const item of items) {
    const w = item.weights[cls] || 0;
    if (w > bestW) {
      best = item;
      bestW = w;
    }
  }
  return best;
}
