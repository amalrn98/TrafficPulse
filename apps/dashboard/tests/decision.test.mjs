import { test, before, after } from 'node:test';
import assert from 'node:assert';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { createJiti } from 'jiti';

const __dirname = dirname(fileURLToPath(import.meta.url));
if (!process.env.DATABASE_URL) process.env.DATABASE_URL = `file:${resolve(__dirname, '../dev.db')}`;
const jiti = createJiti(import.meta.url);
const { decisionFromEnv, inDecisionScope, setDecisionConfig } = await jiti.import(resolve(__dirname, '../src/lib/decision.ts'));
const { processEvent } = await jiti.import(resolve(__dirname, '../src/lib/pipeline.ts'));
const { validateIngestPayload } = await jiti.import(resolve(__dirname, '../src/lib/validation.ts'));
const { dbStore } = await jiti.import(resolve(__dirname, '../src/lib/db.ts'));
const { prisma } = await jiti.import(resolve(__dirname, '../src/lib/prisma.ts'));

const MODEL_PATH = resolve(__dirname, '../../../packages/classifier/tests/fixtures/tree-model.synthetic.json');
let site;

before(async () => {
  await prisma.site.deleteMany({ where: { domain: 'decision.test' } });
  site = await dbStore.getOrCreateSite('decision.test', 'Decision', false);
});
after(async () => {
  setDecisionConfig(undefined);
  await prisma.event.deleteMany({ where: { siteId: site.id } });
  await prisma.session.deleteMany({ where: { siteId: site.id } });
  await prisma.reviewItem.deleteMany({ where: { siteId: site.id } });
  await prisma.site.deleteMany({ where: { id: site.id } });
});

test('config: off by default, unknown backend and missing settings disable it', () => {
  assert.strictEqual(decisionFromEnv({}), undefined);
  assert.strictEqual(decisionFromEnv({ DECISION_MODEL: 'nope' }), undefined);
  assert.strictEqual(decisionFromEnv({ DECISION_MODEL: 'tree' }), undefined);
  assert.strictEqual(decisionFromEnv({ DECISION_MODEL: 'systemone' }), undefined);
});

test('config: the narrow scope asks only about no-script requests from home networks (DEC-046)', () => {
  const local = { DECISION_MODEL: 'systemone', DECISION_MODEL_URL: 'http://127.0.0.1:8000' };
  assert.strictEqual(decisionFromEnv(local).scope, 'all');
  assert.strictEqual(decisionFromEnv({ ...local, DECISION_MODEL_SCOPE: 'no_script_residential' }).scope, 'no_script_residential');
  assert.strictEqual(decisionFromEnv({ ...local, DECISION_MODEL_SCOPE: 'bogus' }).scope, 'all');
  assert.ok(inDecisionScope('all', { hasSensorSignals: true, networkType: 'datacenter' }));
  assert.ok(inDecisionScope(undefined, { hasSensorSignals: true }));
  assert.ok(inDecisionScope('no_script_residential', { hasSensorSignals: false, networkType: 'residential_or_mobile' }));
  assert.ok(!inDecisionScope('no_script_residential', { hasSensorSignals: true, networkType: 'residential_or_mobile' }));
  assert.ok(!inDecisionScope('no_script_residential', { hasSensorSignals: false, networkType: 'datacenter' }));
});

test('config: a backend that sends data off the machine needs the explicit opt-in', () => {
  assert.strictEqual(decisionFromEnv({ DECISION_MODEL: 'gemini' }), undefined);
  assert.strictEqual(decisionFromEnv({ DECISION_MODEL: 'systemone', DECISION_MODEL_URL: 'https://models.example.com' }), undefined);
  assert.ok(decisionFromEnv({ DECISION_MODEL: 'systemone', DECISION_MODEL_URL: 'http://127.0.0.1:8000' }), 'localhost is not remote');
  assert.ok(decisionFromEnv({ DECISION_MODEL: 'gemini', DECISION_MODEL_SEND_VISITOR_DATA: 'true' }));
});

test('config: a synthetic-trained tree model stays in shadow mode unless allowed', () => {
  const c = decisionFromEnv({ DECISION_MODEL: 'tree', DECISION_MODEL_PATH: MODEL_PATH, DECISION_MODEL_MODE: 'open' });
  assert.strictEqual(c.mode, 'shadow');
  const c2 = decisionFromEnv({ DECISION_MODEL: 'tree', DECISION_MODEL_PATH: MODEL_PATH, DECISION_MODEL_MODE: 'open', DECISION_MODEL_ALLOW_SYNTHETIC: 'true' });
  assert.strictEqual(c2.mode, 'open');
  assert.strictEqual(decisionFromEnv({ DECISION_MODEL: 'tree', DECISION_MODEL_PATH: MODEL_PATH, DECISION_MODEL_MODE: 'bad' }).mode, 'shadow');
});

const mk = (ua, extra = {}) => validateIngestPayload({ siteId: site.id, path: '/d', method: 'GET', ...extra }, ua).data;
const base = () => ({ site: { id: site.id, domain: site.domain, isDemo: false }, clientIp: '198.51.100.20', keyed: true });

test('pipeline: shadow mode stores the answer and keeps the label', async () => {
  setDecisionConfig(decisionFromEnv({ DECISION_MODEL: 'tree', DECISION_MODEL_PATH: MODEL_PATH }));
  const r = await processEvent({ ...base(), requestId: 'd1', payload: mk('Mozilla/5.0 (compatible; odd-client)'), headerRecord: { accept: '*/*' } });
  const e = await prisma.event.findUnique({ where: { id: r.eventId } });
  assert.ok(e.modelName, 'the model answer is stored');
  assert.strictEqual(e.modelApplied, false);
  assert.ok(JSON.parse(e.modelProbs).human_browser >= 0);
  assert.notStrictEqual(r.decidedBy, 'decision_model');
});

test('pipeline: the fast path is not sent to the model', async () => {
  setDecisionConfig(decisionFromEnv({ DECISION_MODEL: 'tree', DECISION_MODEL_PATH: MODEL_PATH }));
  const r = await processEvent({ ...base(), requestId: 'd2', payload: mk('Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)') });
  const e = await prisma.event.findUnique({ where: { id: r.eventId } });
  assert.strictEqual(e.modelName, null);
});

test('pipeline: a failing backend leaves the evidence-scoring label', async () => {
  setDecisionConfig({ mode: 'open', timeoutMs: 50, backend: { name: 'broken', remote: false, decide: async () => { throw new Error('down'); } } });
  const r = await processEvent({ ...base(), requestId: 'd3', payload: mk('Mozilla/5.0 (compatible; odd-client)'), headerRecord: { accept: '*/*' } });
  assert.strictEqual(r.decidedBy, 'evidence_scoring');
  setDecisionConfig({ mode: 'open', timeoutMs: 30, backend: { name: 'slow', remote: false, decide: (_i, signal) => new Promise((_, rej) => signal.addEventListener('abort', () => rej(new Error('aborted')))) } });
  const t0 = Date.now();
  const r2 = await processEvent({ ...base(), requestId: 'd4', payload: mk('Mozilla/5.0 (compatible; odd-client)'), headerRecord: { accept: '*/*' } });
  assert.ok(Date.now() - t0 < 2000);
  assert.strictEqual(r2.decidedBy, 'evidence_scoring');
});

test('pipeline: open mode applies a confident answer as inferred, decided by the model', async () => {
  setDecisionConfig({ mode: 'open', timeoutMs: 100, backend: { name: 'fixed', remote: false, decide: async () => ({ model: 'fixed', probabilities: { human_browser: 0.05, ai_agent: 0.9, automation_tool: 0.05 }, calibrated: false, latencyMs: 0.1 }) } });
  const r = await processEvent({ ...base(), requestId: 'd5', payload: mk('Mozilla/5.0 (compatible; odd-client)'), headerRecord: { accept: '*/*' } });
  assert.strictEqual(r.decidedBy, 'decision_model');
  assert.strictEqual(r.actorType, 'ai_agent');
  assert.strictEqual(r.verificationStatus, 'inferred');
  const e = await prisma.event.findUnique({ where: { id: r.eventId } });
  assert.strictEqual(e.modelApplied, true);
  setDecisionConfig(undefined);
});

test('config: calibrated confidence needs an informative calibration on non-synthetic data, or the explicit allow', () => {
  const fixtureFile = JSON.parse(readFileSync(MODEL_PATH, 'utf8'));
  const read = (f) => () => JSON.stringify(f);
  const env = { DECISION_MODEL: 'tree', DECISION_MODEL_PATH: 'x', DECISION_MODEL_CONFIDENCE: 'model' };
  // The synthetic fixture: kept heuristic.
  assert.strictEqual(decisionFromEnv(env, read(fixtureFile)).calibratedConfidence, false);
  // Synthetic allowed, but the bundled calibration only learned the base rate (spread < 0.02).
  const flat = { ...fixtureFile, calibration: { ...fixtureFile.calibration, measured: { ...fixtureFile.calibration.measured, spread: 0.001 } } };
  assert.strictEqual(decisionFromEnv({ ...env, DECISION_MODEL_ALLOW_SYNTHETIC: 'true' }, read(flat)).calibratedConfidence, false);
  // Real-trained model with an informative calibration: allowed.
  const real = { ...fixtureFile, training: { ...fixtureFile.training, synthetic: false }, calibration: { ...fixtureFile.calibration, measured: { ...fixtureFile.calibration.measured, spread: 0.2, synthetic: false } } };
  const c = decisionFromEnv(env, read(real));
  assert.strictEqual(c.calibratedConfidence, true);
  assert.strictEqual(c.backend.calibrated, true);
  // Calibration turned off: kept heuristic.
  assert.strictEqual(decisionFromEnv({ ...env, DECISION_MODEL_CALIBRATION: 'false' }, read(real)).calibratedConfidence, false);
  // Without the setting: heuristic.
  assert.strictEqual(decisionFromEnv({ DECISION_MODEL: 'tree', DECISION_MODEL_PATH: 'x' }, read(real)).calibratedConfidence, false);
});

test('pipeline: a calibrated confidence is stored with its type', async () => {
  setDecisionConfig({
    mode: 'open',
    timeoutMs: 100,
    calibratedConfidence: true,
    backend: { name: 'cal', remote: false, decide: async () => ({ model: 'cal', probabilities: { human_browser: 0.03, ai_agent: 0.97 }, calibrated: true, latencyMs: 0.1 }) },
  });
  const r = await processEvent({ ...base(), requestId: 'd6', payload: mk('Mozilla/5.0 (compatible; odd-client)'), headerRecord: { accept: '*/*' } });
  assert.strictEqual(r.confidenceType, 'calibrated');
  assert.strictEqual(r.confidence, 0.97);
  const e = await prisma.event.findUnique({ where: { id: r.eventId } });
  assert.strictEqual(e.confidenceType, 'calibrated');
  setDecisionConfig(undefined);
});
