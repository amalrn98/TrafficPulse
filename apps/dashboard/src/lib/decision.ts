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

  let backend: DecisionBackend;
  try {
    if (kind === 'tree') {
      if (!env.DECISION_MODEL_PATH) throw new Error('DECISION_MODEL_PATH is required');
      const file = JSON.parse(readFile(env.DECISION_MODEL_PATH)) as TreeModelFile;
      const model = new TreeModel(file);
      if (file.training?.synthetic !== false && mode !== 'shadow' && env.DECISION_MODEL_ALLOW_SYNTHETIC !== 'true') {
        logger.warn('The tree model was trained on synthetic harness data only; running it in shadow mode', {
          model: model.name,
          hint: 'Set DECISION_MODEL_ALLOW_SYNTHETIC=true to let it change labels',
        });
        mode = 'shadow';
      }
      backend = new TreeBackend(model);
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
  logger.info('Decision model on', { model: backend.name, mode, remote: backend.remote, timeoutMs });
  return { backend, mode, timeoutMs };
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
