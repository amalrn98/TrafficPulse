import { readFileSync } from 'fs';
import { TreeModel, TreeModelFile, DecisionApplyMode } from '@trafficpulse/classifier';
import { DecisionBackend, GeminiBackend, SystemOneBackend, TreeBackend } from '@trafficpulse/classifier/server';
import { logger } from './logger';

/**
 * Decision model (Layer 4) configuration for the dashboard server (DEC-039). Off by default.
 *
 *   DECISION_MODEL=tree       DECISION_MODEL_PATH=/models/tree-model.json   (in process, CPU)
 *   DECISION_MODEL=systemone  DECISION_MODEL_URL=http://127.0.0.1:8000 DECISION_MODEL_NAME=my-model
 *   DECISION_MODEL=gemini     GEMINI_API_KEY=...  (hosted)
 *
 * DECISION_MODEL_MODE: shadow (default: record the answer, never change the label),
 * unknown_only (label what evidence scoring left unknown) or open (any label not settled by
 * the fast path or hard evidence).
 *
 * DECISION_MODEL_CONFIDENCE: heuristic (default) or model. With `model`, the calibrated
 * probability of the final label replaces the heuristic confidence for every request the model
 * was asked about (not in shadow mode), and `confidenceType` becomes `calibrated` (DEC-040). It
 * needs a tree model whose file has a calibration that separates the classes on held-out data.
 *
 * Two guards an operator has to turn off on purpose:
 * - A backend that sends request data off the machine (Gemini, or a /v1/systemone server that is
 *   not on localhost) needs DECISION_MODEL_SEND_VISITOR_DATA=true. That is the owner decision
 *   DEC-022 asks for before real traffic reaches a hosted model.
 * - A tree model trained only on synthetic harness data runs in shadow mode unless
 *   DECISION_MODEL_ALLOW_SYNTHETIC=true.
 */

export interface DecisionConfig {
  backend: DecisionBackend;
  mode: DecisionApplyMode;
  timeoutMs: number;
  /** Replace the heuristic confidence with the model's calibrated probability (DEC-040). */
  calibratedConfidence?: boolean;
}

const MODES: DecisionApplyMode[] = ['shadow', 'unknown_only', 'open'];

export function decisionFromEnv(env: NodeJS.ProcessEnv = process.env, readFile: (p: string) => string = (p) => readFileSync(p, 'utf8')): DecisionConfig | undefined {
  const kind = (env.DECISION_MODEL || 'off').trim().toLowerCase();
  if (kind === 'off' || kind === '') return undefined;
  let mode = (env.DECISION_MODEL_MODE || 'shadow').trim() as DecisionApplyMode;
  if (!MODES.includes(mode)) {
    logger.error('DECISION_MODEL_MODE must be shadow, unknown_only or open; using shadow', { value: mode });
    mode = 'shadow';
  }
  const timeoutMs = Number(env.DECISION_MODEL_TIMEOUT_MS) > 0 ? Number(env.DECISION_MODEL_TIMEOUT_MS) : kind === 'tree' ? 50 : 200;
  const sendAllowed = env.DECISION_MODEL_SEND_VISITOR_DATA === 'true';

  const confidenceSetting = (env.DECISION_MODEL_CONFIDENCE || 'heuristic').trim().toLowerCase();
  if (confidenceSetting !== 'heuristic' && confidenceSetting !== 'model') {
    logger.error('DECISION_MODEL_CONFIDENCE must be heuristic or model; using heuristic', { value: confidenceSetting });
  }
  let calibratedConfidence = confidenceSetting === 'model';

  let backend: DecisionBackend;
  try {
    if (kind === 'tree') {
      if (!env.DECISION_MODEL_PATH) throw new Error('DECISION_MODEL_PATH is required');
      const file = JSON.parse(readFile(env.DECISION_MODEL_PATH)) as TreeModelFile;
      const model = new TreeModel(file);
      const synthetic = file.training?.synthetic !== false;
      const allowSynthetic = env.DECISION_MODEL_ALLOW_SYNTHETIC === 'true';
      if (synthetic && mode !== 'shadow' && !allowSynthetic) {
        logger.warn('The tree model was trained on synthetic harness data only; running it in shadow mode', {
          model: model.name,
          hint: 'Set DECISION_MODEL_ALLOW_SYNTHETIC=true to let it change labels',
        });
        mode = 'shadow';
      }
      const tree = new TreeBackend(model, { useCalibration: env.DECISION_MODEL_CALIBRATION !== 'false' });
      if (calibratedConfidence) {
        const why = !tree.calibrated
          ? 'the model file has no calibration (or DECISION_MODEL_CALIBRATION=false)'
          : !model.calibrator!.informative
            ? 'its calibration learned little more than the base rate on held-out data'
            : synthetic && !allowSynthetic
              ? 'it was calibrated on synthetic harness data only'
              : undefined;
        if (why) {
          logger.warn('Keeping heuristic confidence values', { model: model.name, reason: why });
          calibratedConfidence = false;
        }
      }
      backend = tree;
    } else if (kind === 'systemone') {
      if (!env.DECISION_MODEL_URL) throw new Error('DECISION_MODEL_URL is required');
      backend = new SystemOneBackend(env.DECISION_MODEL_NAME || 'systemone', env.DECISION_MODEL_URL, timeoutMs);
    } else if (kind === 'gemini') {
      backend = new GeminiBackend(env.GEMINI_API_KEY || undefined, timeoutMs);
    } else {
      throw new Error(`unknown DECISION_MODEL ${kind}`);
    }
  } catch (err) {
    logger.error('Decision model disabled', { error: err instanceof Error ? err.message : String(err) });
    return undefined;
  }

  if (backend.remote && !sendAllowed) {
    logger.error('Decision model disabled: it would send request data off this machine', {
      model: backend.name,
      hint: 'Set DECISION_MODEL_SEND_VISITOR_DATA=true only after the owner accepts it (DEC-022, DEC-039)',
    });
    return undefined;
  }
  if (calibratedConfidence && kind !== 'tree') {
    logger.warn('Keeping heuristic confidence values: only a calibrated tree model can replace them', { model: backend.name });
    calibratedConfidence = false;
  }
  logger.info('Decision model on', { model: backend.name, mode, remote: backend.remote, timeoutMs, calibratedConfidence });
  return { backend, mode, timeoutMs, calibratedConfidence };
}

const g = globalThis as unknown as { __tpDecision?: DecisionConfig | null };

export function getDecisionConfig(): DecisionConfig | undefined {
  if (g.__tpDecision === undefined) g.__tpDecision = decisionFromEnv() ?? null;
  return g.__tpDecision ?? undefined;
}

/** For tests. */
export function setDecisionConfig(c: DecisionConfig | undefined | null): void {
  g.__tpDecision = c === undefined ? undefined : c;
}
