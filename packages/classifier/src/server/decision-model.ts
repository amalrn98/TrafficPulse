import type { DecisionInput, DecisionState } from '../decision/features';
import { TreeModel } from '../decision/tree-model';

/**
 * Decision-model backends (Layer 4, DEC-039). Every backend answers the same question for one
 * request: a probability per class. The tree backend runs in process on the CPU. The HTTP
 * backends send the request state (`DecisionState`: User-Agent, filtered headers, browser
 * checks, evidence ids; never an IP, path or host) to a server: any server that speaks
 * `POST /v1/systemone`, or the Google Gemini Decisions API. Those leave the machine, so the
 * dashboard only builds them with an explicit opt-in.
 */

export interface DecisionAnswer {
  model: string;
  probabilities: Record<string, number>;
  calibrated: boolean;
  latencyMs: number;
}

export interface DecisionBackend {
  readonly name: string;
  /** True when the backend sends request data off the machine. */
  readonly remote: boolean;
  decide(input: DecisionInput, signal?: AbortSignal): Promise<DecisionAnswer>;
}

/** The classes a text model is asked about, with the descriptions used in the pilot (run_model.py). */
export const DECISION_CLASSES = ['human_browser', 'ai_agent', 'automation_tool'] as const;
export const DECISION_DESCRIPTIONS: Record<(typeof DECISION_CLASSES)[number], string> = {
  human_browser: 'A person using an ordinary web browser.',
  ai_agent: 'An AI agent acting for a user, often by driving a real browser.',
  automation_tool: 'A script, scraper or headless browser automation.',
};
export const DECISION_INSTRUCTIONS =
  'Who or what sent this web request? Use the user agent, the headers, the browser checks and the listed signals.';

export function buildSystemOneRequest(state: DecisionState) {
  return {
    state,
    questions: {
      actor: {
        type: 'choice',
        instructions: DECISION_INSTRUCTIONS,
        criteria: Object.fromEntries(DECISION_CLASSES.map((c) => [c, DECISION_DESCRIPTIONS[c]])),
      },
    },
  };
}

/** Reads `answers.actor.probabilities` and normalizes it over the asked classes. */
export function parseSystemOneAnswer(body: unknown): Record<string, number> {
  const probs = (body as { answers?: { actor?: { probabilities?: Record<string, unknown> } } })?.answers?.actor?.probabilities;
  if (!probs || typeof probs !== 'object') throw new Error('decision model: answer has no probabilities');
  const out: Record<string, number> = {};
  let total = 0;
  for (const c of DECISION_CLASSES) {
    const v = Number(probs[c]);
    out[c] = Number.isFinite(v) && v > 0 ? v : 0;
    total += out[c];
  }
  if (total <= 0) throw new Error('decision model: probabilities sum to zero');
  for (const c of DECISION_CLASSES) out[c] = out[c] / total;
  return out;
}

export class TreeBackend implements DecisionBackend {
  readonly remote = false;
  readonly name: string;
  /** True when answers are calibrated: the file has a calibration and it was not turned off. */
  readonly calibrated: boolean;
  constructor(private readonly model: TreeModel, opts: { useCalibration?: boolean } = {}) {
    this.name = model.name;
    this.calibrated = !!model.calibrator && opts.useCalibration !== false;
  }
  async decide(input: DecisionInput): Promise<DecisionAnswer> {
    const t0 = performance.now();
    const probabilities = this.model.predict(input.features, this.calibrated);
    return { model: this.name, probabilities, calibrated: this.calibrated, latencyMs: performance.now() - t0 };
  }
}

async function postJson(url: string, body: unknown, headers: Record<string, string>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) throw new Error(`decision model: HTTP ${res.status}`);
  return res.json();
}

/** Any server that answers `POST /v1/systemone` (DEC-020). */
export class SystemOneBackend implements DecisionBackend {
  readonly remote: boolean;
  constructor(
    readonly name: string,
    private readonly baseUrl: string,
    private readonly timeoutMs = 200,
    private readonly headers: Record<string, string> = {}
  ) {
    const host = new URL(baseUrl).hostname;
    this.remote = !(host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]');
  }
  async decide(input: DecisionInput, signal?: AbortSignal): Promise<DecisionAnswer> {
    const t0 = performance.now();
    const body = await postJson(`${this.baseUrl.replace(/\/+$/, '')}/v1/systemone`, buildSystemOneRequest(input.state), this.headers, this.timeoutMs, signal);
    return { model: this.name, probabilities: parseSystemOneAnswer(body), calibrated: false, latencyMs: performance.now() - t0 };
  }
}

export const GEMINI_DECISIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/decisions';
export const GEMINI_DECISION_MODEL = 'gemini-decision-1';

/** The Google Gemini Decisions API (DEC-019). Hosted: data leaves the machine. */
export class GeminiBackend implements DecisionBackend {
  readonly remote = true;
  readonly name = GEMINI_DECISION_MODEL;
  constructor(private readonly apiKey: string | undefined, private readonly timeoutMs = 1000, private readonly url = GEMINI_DECISIONS_URL) {}
  async decide(input: DecisionInput, signal?: AbortSignal): Promise<DecisionAnswer> {
    const t0 = performance.now();
    const req = buildSystemOneRequest(input.state);
    const headers: Record<string, string> = this.apiKey ? { 'x-goog-api-key': this.apiKey } : {};
    const body = await postJson(
      this.url,
      { model: GEMINI_DECISION_MODEL, input: stableStringify(input.state), questions: req.questions },
      headers,
      this.timeoutMs,
      signal
    );
    return { model: this.name, probabilities: parseSystemOneAnswer(body), calibrated: false, latencyMs: performance.now() - t0 };
  }
}

/** JSON with sorted keys, as Python's json.dumps(sort_keys=True) writes it in the pilot. */
export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(', ')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as Record<string, unknown>)
      .sort()
      .map((k) => `${JSON.stringify(k)}: ${stableStringify((v as Record<string, unknown>)[k])}`)
      .join(', ')}}`;
  }
  return JSON.stringify(v);
}
