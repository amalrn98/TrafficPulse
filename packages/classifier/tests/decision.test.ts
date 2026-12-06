import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import http from 'node:http';
import {
  TreeModel,
  TreeModelFile,
  buildDecisionInput,
  getDefaultKnownFacts,
  TrafficClassifier,
  applyModelDecision,
  RequestMetadata,
} from '../src';
import { SystemOneBackend, TreeBackend, buildSystemOneRequest, parseSystemOneAnswer, stableStringify } from '../src/server';

const fixture = (): TreeModelFile => JSON.parse(readFileSync(resolve(__dirname, '../../tests/fixtures/tree-model.synthetic.json'), 'utf8'));

test('tree model: probabilities match LightGBM on every parity sample', () => {
  const file = fixture();
  const m = new TreeModel(file);
  assert.ok(file.parity && file.parity.length >= 20);
  for (const s of file.parity!) {
    const p = m.predictVector(Float64Array.from(s.x));
    p.forEach((v, i) => assert.ok(Math.abs(v - s.p[i]) < 1e-9, `class ${i}: ${v} vs ${s.p[i]}`));
  }
});

test('tree model: a three-class LightGBM model matches too (softmax path)', () => {
  const file: TreeModelFile = JSON.parse(readFileSync(resolve(__dirname, '../../tests/fixtures/tree-model.multiclass.synthetic.json'), 'utf8'));
  assert.strictEqual(file.objective, 'multiclass');
  assert.strictEqual(file.classes.length, 3);
  const m = new TreeModel(file);
  for (const s of file.parity!) {
    const p = m.predictVector(Float64Array.from(s.x));
    p.forEach((v, i) => assert.ok(Math.abs(v - s.p[i]) < 1e-9, `class ${i}: ${v} vs ${s.p[i]}`));
  }
});

test('tree model: multiclass softmax, zero-as-missing and unknown features', () => {
  const file: TreeModelFile = {
    schema: 'trafficpulse.tree-model/1',
    name: 't',
    classes: ['a', 'b', 'c'],
    featureNames: ['x', 'y'],
    objective: 'multiclass',
    numClass: 3,
    trees: [
      { f: 0, t: 0.5, dl: true, m: 'Zero', l: { leaf: 1 }, r: { leaf: -1 } },
      { leaf: 0 },
      { f: 1, t: 2, dl: false, m: 'None', l: { leaf: 0.5 }, r: { leaf: 2 } },
    ],
  };
  const m = new TreeModel(file);
  const p0 = m.predict({ x: 0, y: 3, unknown: 9 });
  const e = [Math.exp(1), Math.exp(0), Math.exp(2)];
  const sum = e[0] + e[1] + e[2];
  assert.ok(Math.abs(p0.a - e[0] / sum) < 1e-12, 'x=0 is missing under Zero and goes to the default (left) side');
  const p1 = m.predict({ x: 1, y: 1 });
  assert.ok(p1.a < p1.b, 'x=1 goes right');
});

test('tree model: invalid files are refused', () => {
  const good = fixture();
  assert.throws(() => new TreeModel({ ...good, schema: 'x' as never }));
  assert.throws(() => new TreeModel({ ...good, trees: [{ f: 999, t: 0, dl: true, m: 'None', l: { leaf: 0 }, r: { leaf: 0 } }] }));
  assert.throws(() => new TreeModel({ ...good, objective: 'lambdarank' as never }));
});

const facts = getDefaultKnownFacts();
const meta = (ua: string, headers: Record<string, string> = {}): RequestMetadata => ({ userAgent: ua, headers });

test('features: the same builder for training and runtime, no address or host in the state', () => {
  const m = meta('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36', {
    host: 'example.com',
    accept: '*/*',
    cookie: 'a=1',
  });
  const input = buildDecisionInput({ ...m, ip: '203.0.113.9' }, facts, { networkType: 'datacenter' });
  assert.strictEqual(input.features.net_datacenter, 1);
  assert.strictEqual(input.features.hdr_accept_wildcard, 1);
  const text = JSON.stringify(input.state);
  assert.ok(!text.includes('203.0.113.9'));
  assert.strictEqual(input.state.headers.host, undefined, 'the Host header is not in the state');
  assert.strictEqual(input.state.headers.cookie, undefined, 'cookies are not in the state');
  assert.ok(!Object.values(input.state.headers).some((v) => v === 'example.com' || v === 'a=1'));
});

test('apply: shadow never changes the label; unknown_only and open follow the threshold', () => {
  const m = meta('curl/8.0');
  const base = TrafficClassifier.classify(meta('Mozilla/5.0 (compatible; x)', { accept: '*/*' }), facts);
  assert.strictEqual(base.decidedBy, 'evidence_scoring');
  const answer = { model: 'm', probabilities: { human_browser: 0.1, ai_agent: 0.8, automation_tool: 0.1 } };
  const shadow = applyModelDecision(base, m, facts, answer, 'shadow', false);
  assert.strictEqual(shadow.actorType, base.actorType);
  assert.strictEqual(shadow.modelDecision?.reason, 'shadow');

  const unknownBase = { ...base, actorType: 'unknown' as const };
  const applied = applyModelDecision(unknownBase, m, facts, answer, 'unknown_only', false);
  assert.strictEqual(applied.actorType, 'ai_agent');
  assert.strictEqual(applied.decidedBy, 'decision_model');
  assert.strictEqual(applied.verificationStatus, 'inferred');
  assert.strictEqual(applied.confidenceType, 'heuristic');
  assert.ok(applied.reasonCodes.includes('DECISION_MODEL'));
  assert.ok(applied.evidence.some((e) => e.startsWith('decision_model:m:ai_agent')));

  const close = { model: 'm', probabilities: { human_browser: 0.45, ai_agent: 0.55, automation_tool: 0 } };
  assert.strictEqual(applyModelDecision(unknownBase, m, facts, close, 'open', false).modelDecision?.reason, 'below_threshold');
  const labeled = { ...base, actorType: 'human_browser' as const };
  assert.strictEqual(applyModelDecision(labeled, m, facts, answer, 'unknown_only', false).modelDecision?.reason, 'kept_label');
  assert.strictEqual(applyModelDecision(labeled, m, facts, answer, 'open', false).actorType, 'ai_agent');
});

test('apply: the fast path and hard evidence are never overridden', () => {
  const gptbot = TrafficClassifier.classify(meta('Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)'), facts);
  assert.strictEqual(gptbot.decidedBy, 'fast_path');
  const answer = { model: 'm', probabilities: { human_browser: 0.99, ai_agent: 0.01, automation_tool: 0 } };
  const r = applyModelDecision(gptbot, meta('x'), facts, answer, 'open', false);
  assert.strictEqual(r.actorType, gptbot.actorType);
  assert.strictEqual(r.modelDecision?.reason, 'not_open');
  const scored = TrafficClassifier.classify(meta('Mozilla/5.0 (compatible; x)'), facts);
  assert.strictEqual(applyModelDecision(scored, meta('x'), facts, answer, 'open', true).modelDecision?.reason, 'not_open');
});

test('tree backend answers in process', async () => {
  const b = new TreeBackend(new TreeModel(fixture()));
  assert.strictEqual(b.remote, false);
  const input = buildDecisionInput(meta('python-requests/2.31'), facts);
  const a = await b.decide(input);
  const total = Object.values(a.probabilities).reduce((x, y) => x + y, 0);
  assert.ok(Math.abs(total - 1) < 1e-9);
});

test('systemone backend: request shape, answer parsing, timeout and remote flag', async () => {
  let seen: { url?: string; body?: unknown } = {};
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen = { url: req.url, body: JSON.parse(body) };
      if (seen.body && (seen.body as { state: { user_agent: string } }).state.user_agent === 'slow') return setTimeout(() => res.end('{}'), 500);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ answers: { actor: { probabilities: { human_browser: 2, ai_agent: 6, automation_tool: 2, other: 9 } } } }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as { port: number }).port;
  const b = new SystemOneBackend('local', `http://127.0.0.1:${port}`, 200);
  assert.strictEqual(b.remote, false);
  assert.strictEqual(new SystemOneBackend('x', 'https://models.example.com').remote, true);
  const a = await b.decide(buildDecisionInput(meta('python-requests/2.31'), facts));
  assert.strictEqual(seen.url, '/v1/systemone');
  assert.deepStrictEqual(Object.keys((seen.body as { questions: { actor: { criteria: object } } }).questions.actor.criteria), ['human_browser', 'ai_agent', 'automation_tool']);
  assert.ok(Math.abs(a.probabilities.ai_agent - 0.6) < 1e-12, 'normalized over the asked classes');
  await assert.rejects(() => b.decide(buildDecisionInput(meta('slow'), facts)));
  srv.closeAllConnections();
  srv.close();
});

test('answer parsing refuses empty answers; stable JSON matches the pilot format', () => {
  assert.throws(() => parseSystemOneAnswer({}));
  assert.throws(() => parseSystemOneAnswer({ answers: { actor: { probabilities: { human_browser: 0 } } } }));
  assert.strictEqual(stableStringify({ b: 1, a: [true, null, 'x'] }), '{"a": [true, null, "x"], "b": 1}');
  assert.ok(buildSystemOneRequest({ user_agent: 'u', headers: {}, sensor: null, signals: [] }).questions.actor.type === 'choice');
});
