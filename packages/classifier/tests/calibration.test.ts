import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Calibrator, CalibrationFile, TreeModel, TreeModelFile, TrafficClassifier, applyModelDecision, getDefaultKnownFacts, RequestMetadata } from '../src';
import { TreeBackend } from '../src/server';

const load = (name: string): TreeModelFile => JSON.parse(readFileSync(resolve(__dirname, `../../tests/fixtures/${name}`), 'utf8'));
const facts = getDefaultKnownFacts();
const meta = (ua: string, headers: Record<string, string> = {}): RequestMetadata => ({ userAgent: ua, headers, ip: '198.51.100.7' });

for (const name of ['tree-model.synthetic.json', 'tree-model.sigmoid.synthetic.json', 'tree-model.multiclass.synthetic.json']) {
  test(`calibration: matches the Python calibrator on every parity sample (${name})`, () => {
    const file = load(name);
    const model = new TreeModel(file);
    assert.ok(model.calibrator, 'the fixture has a calibration');
    for (const s of file.parity!) {
      assert.ok(s.pc, 'parity sample has calibrated probabilities');
      const got = model.predictCalibratedVector(Float64Array.from(s.x));
      got.forEach((v, i) => assert.ok(Math.abs(v - s.pc![i]) < 1e-9, `${v} vs ${s.pc![i]}`));
      assert.ok(Math.abs(got.reduce((a, b) => a + b, 0) - 1) < 1e-9);
    }
  });
}

test('calibration: the held-out measurement is recorded and the synthetic flag is set', () => {
  const m = load('tree-model.synthetic.json').calibration!.measured!;
  assert.ok(m.groups > 5 && m.rows > 100);
  assert.strictEqual(m.synthetic, true);
  for (const k of ['eceRaw', 'eceCalibrated', 'spread'] as const) assert.ok(Number.isFinite(m[k]));
});

test('calibration: isotonic interpolation clips at both ends; multiclass renormalizes', () => {
  const two: CalibrationFile = { schema: 'trafficpulse.calibration/1', method: 'isotonic', classes: ['a', 'b'], perClass: { b: { x: [0.2, 0.6], y: [0.1, 0.9] } } };
  const c = new Calibrator(two);
  assert.deepStrictEqual(c.apply([0.9, 0.1]), [0.9, 0.1]);
  assert.deepStrictEqual(c.apply([0.1, 0.9]).map((v) => Math.round(v * 1e9) / 1e9), [0.1, 0.9]);
  assert.ok(Math.abs(c.apply([0.6, 0.4])[1] - 0.5) < 1e-12);
  const three: CalibrationFile = {
    schema: 'trafficpulse.calibration/1',
    method: 'sigmoid',
    classes: ['a', 'b', 'c'],
    perClass: { a: { a: 0, b: 0 }, b: { a: 0, b: 0 }, c: { a: 0, b: 0 } },
  };
  assert.deepStrictEqual(new Calibrator(three).apply([0.7, 0.2, 0.1]).map((v) => Math.round(v * 1e9) / 1e9), [0.333333333, 0.333333333, 0.333333333]);
});

test('calibration: a near-constant calibration is marked as not informative', () => {
  const flat: CalibrationFile = {
    schema: 'trafficpulse.calibration/1',
    method: 'isotonic',
    classes: ['a', 'b'],
    perClass: { b: { x: [0, 1], y: [0.7, 0.7] } },
    measured: { rows: 10, groups: 3, eceRaw: 0.2, eceCalibrated: 0.01, spread: 0.001 },
  };
  assert.strictEqual(new Calibrator(flat).informative, false);
  assert.strictEqual(new Calibrator({ ...flat, measured: { ...flat.measured!, spread: 0.1 } }).informative, true);
});

test('calibration: invalid tables are refused', () => {
  const base = load('tree-model.synthetic.json');
  const bad = (cal: unknown) => assert.throws(() => new TreeModel({ ...base, calibration: cal as CalibrationFile }));
  bad({ ...base.calibration, schema: 'x' });
  bad({ ...base.calibration, classes: ['human_browser', 'ai_agent'] });
  bad({ ...base.calibration, perClass: {} });
  bad({ schema: 'trafficpulse.calibration/1', method: 'isotonic', classes: base.classes, perClass: { [base.classes[1]]: { x: [0.5, 0.1], y: [0, 1] } } });
  bad({ schema: 'trafficpulse.calibration/1', method: 'isotonic', classes: base.classes, perClass: { [base.classes[1]]: { x: [0.1], y: [1.5] } } });
  bad({ schema: 'trafficpulse.calibration/1', method: 'sigmoid', classes: base.classes, perClass: { [base.classes[1]]: { a: NaN, b: 0 } } });
});

test('tree backend: calibrated answers unless turned off', async () => {
  const model = new TreeModel(load('tree-model.synthetic.json'));
  const { buildDecisionInput } = await import('../src');
  const input = buildDecisionInput(meta('python-requests/2.31'), facts);
  const cal = await new TreeBackend(model).decide(input);
  assert.strictEqual(cal.calibrated, true);
  const raw = await new TreeBackend(model, { useCalibration: false }).decide(input);
  assert.strictEqual(raw.calibrated, false);
  assert.deepStrictEqual(raw.probabilities, model.predict(input.features));
});

test('apply: calibrated probabilities replace the confidence only when asked', () => {
  const base = TrafficClassifier.classify(meta('Mozilla/5.0 (compatible; x)', { accept: '*/*' }), facts);
  assert.strictEqual(base.decidedBy, 'evidence_scoring');
  const labeled = { ...base, actorType: 'human_browser' as const, confidence: 0.55 };
  const answer = { model: 'm', probabilities: { human_browser: 0.7, ai_agent: 0.3 }, calibrated: true };

  const off = applyModelDecision(labeled, meta('x'), facts, answer, 'unknown_only', false);
  assert.strictEqual(off.confidence, 0.55);
  assert.strictEqual(off.confidenceType, 'heuristic');

  const on = applyModelDecision(labeled, meta('x'), facts, answer, 'unknown_only', false, { calibratedConfidence: true });
  assert.strictEqual(on.actorType, 'human_browser');
  assert.strictEqual(on.confidence, 0.55);
  assert.strictEqual(on.confidenceType, 'heuristic');

  // Shadow mode changes nothing, and an uncalibrated answer never sets a calibrated confidence.
  assert.strictEqual(applyModelDecision(labeled, meta('x'), facts, answer, 'shadow', false, { calibratedConfidence: true }).confidenceType, 'heuristic');
  assert.strictEqual(
    applyModelDecision(labeled, meta('x'), facts, { ...answer, calibrated: false }, 'unknown_only', false, { calibratedConfidence: true }).confidenceType,
    'heuristic'
  );

  // An applied, calibrated answer keeps its probability (no 0.9 cap) only with the option.
  const unknownBase = { ...base, actorType: 'unknown' as const };
  const sure = { model: 'm', probabilities: { human_browser: 0.04, ai_agent: 0.96 }, calibrated: true };
  const applied = applyModelDecision(unknownBase, meta('x'), facts, sure, 'open', false, { calibratedConfidence: true });
  assert.strictEqual(applied.confidence, 0.96);
  assert.strictEqual(applied.confidenceType, 'calibrated');
  const uncapped = applyModelDecision(unknownBase, meta('x'), facts, sure, 'open', false);
  assert.ok(uncapped.confidence <= 0.9);
  assert.strictEqual(uncapped.confidenceType, 'heuristic');
});
