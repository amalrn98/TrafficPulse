import type { DecisionInput, DecisionState } from '../decision/features';
import { TreeModel } from '../decision/tree-model';

/**
 * Decision-model backends (Layer 4, DEC-039). Every backend answers the same question for one
 * request: a probability per class. The tree backend runs in process on the CPU. The HTTP
 * backends send the request state (`DecisionState`: User-Agent, filtered headers, browser
 * checks, evidence ids. Never an IP, path or host) to a server: any server that speaks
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

/** Read answers.actor.probabilities and normalise it over the requested classes. */
export function parseSystemOneAnswer(body: unknown): Record<string, number> {
  const probs = (body as { answers?: { actor?: { probabilities?: Record<string, unknown> } } })?.answers?.actor?.probabilities;
  if (!probs || typeof probs !== 'object') throw new Error('decision model: answer has no probabilities');
  const out: Record<string, number> = {};
  let total = 0;
  for (const c of DECISION_CLASSES) {
    const raw = probs[c];
    const v = typeof raw === 'number' ? raw : 0;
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
  /** True when answers are calibrated: the file has a calibration and it is enabled. */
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

const MAX_MODEL_RESPONSE_BYTES = 256 * 1024;

async function readLimitedText(res: Response, maxBytes: number): Promise<string> {
  const length = Number(res.headers.get('content-length') || 0);
  if (length > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error('decision model: response too large');
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error('decision model: response too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8');
}

async function postJson(url: string, body: unknown, headers: Record<string, string>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('decision model: URL must use http or https');
  }
  const timeout = AbortSignal.timeout(timeoutMs);
  const res = await fetch(parsed.toString(), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`decision model: HTTP ${res.status}`);
  }
  const text = await readLimitedText(res, MAX_MODEL_RESPONSE_BYTES);
  return JSON.parse(text);
}

/** Any server that answers POST /v1/systemone (DEC-020). */
export class SystemOneBackend implements DecisionBackend {
  readonly remote: boolean;
  constructor(
    readonly name: string,
    private readonly baseUrl: string,
    private readonly timeoutMs = 200,
    private readonly headers: Record<string, string> = {}
  ) {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('decision model: baseUrl must use http or https');
    }
    const host = parsed.hostname.replace(/\.$/, '').toLowerCase();
    this.remote = !(host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]');
    if (this.remote && parsed.protocol !== 'https:') {
      throw new Error('decision model: remote baseUrl must use https');
    }
  }
  async decide(input: DecisionInput, signal?: AbortSignal): Promise<DecisionAnswer> {
    const t0 = performance.now();
    const body = await postJson(`${this.baseUrl.replace(/\/+$/, '')}/v1/systemone`, buildSystemOneRequest(input.state), this.headers, this.timeoutMs, signal);
    return { model: this.name, probabilities: parseSystemOneAnswer(body), calibrated: false, latencyMs: performance.now() - t0 };
  }
}

export const GEMINI_DECISIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/decisions';
export const GEMINI_DECISION_MODEL = 'gemini-decision-1';

/** Google Gemini Decisions API backend (DEC-019). Hosted service, so request data leaves the host. */
export class GeminiBackend implements DecisionBackend {
  readonly remote = true;
  readonly name = GEMINI_DECISION_MODEL;
  constructor(private readonly apiKey: string | undefined, private readonly timeoutMs = 1000, private readonly url = GEMINI_DECISIONS_URL) {}
  async decide(input: DecisionInput, signal?: AbortSignal): Promise<DecisionAnswer> {
    if (!this.apiKey) {
      throw new Error('decision model: GEMINI_API_KEY is required for the Gemini backend');
    }
    const t0 = performance.now();
    const req = buildSystemOneRequest(input.state);
    const body = await postJson(
      this.url,
      { model: GEMINI_DECISION_MODEL, input: stableStringify(input.state), questions: req.questions },
      { 'x-goog-api-key': this.apiKey },
      this.timeoutMs,
      signal
    );
    return { model: this.name, probabilities: parseSystemOneAnswer(body), calibrated: false, latencyMs: performance.now() - t0 };
  }
}

/** Produce JSON with sorted keys, matching Python json.dumps(sort_keys=True) in the pilot. */
export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) {
    return `[${v.map((item) => (item === undefined ? 'null' : stableStringify(item))).join(', ')}]`;
  }
  if (v && typeof v === 'object') {
    const obj = v as Record<string, unknown>;
    return `{${Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}: ${stableStringify(obj[k])}`)
      .join(', ')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}
