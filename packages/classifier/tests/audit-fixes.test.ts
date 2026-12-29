import { test } from 'node:test';
import assert from 'node:assert';
import { isIpInCidr } from '../src/ip-ranges';
import { validateTreeModel, type TreeModelFile, type TreeNode } from '../src/decision/tree-model';
import { Calibrator } from '../src/decision/calibration';
import { stableStringify } from '../src/server/decision-model';

test('isIpInCidr matches IPv4-mapped IPv6 addresses against IPv4 and IPv6 CIDRs', () => {
  assert.strictEqual(isIpInCidr('::ffff:192.0.2.10', '192.0.2.0/24'), true);
  assert.strictEqual(isIpInCidr('::ffff:192.0.2.10', '::ffff:192.0.2.0/120'), true);
  assert.strictEqual(isIpInCidr('::ffff:198.51.100.1', '192.0.2.0/24'), false);
});

test('validateTreeModel accepts 63 split edges and rejects 64 split edges', () => {
  const buildChain = (depth: number): TreeNode => {
    let node: TreeNode = { leaf: 0 };
    for (let i = 0; i < depth; i++) {
      node = { f: 0, t: 0, dl: true, m: 'None', l: node, r: { leaf: 0 } };
    }
    return node;
  };
  const base = (root: TreeNode): TreeModelFile => ({
    schema: 'trafficpulse.tree-model/1',
    name: 'depth-test',
    classes: ['human_browser', 'ai_agent'],
    featureNames: ['f0'],
    objective: 'binary',
    numClass: 1,
    trees: [root],
  });
  assert.doesNotThrow(() => validateTreeModel(base(buildChain(63))));
  assert.throws(() => validateTreeModel(base(buildChain(64))));
});

test('Calibrator rejects NaN probability inputs in isotonic interpolation', () => {
  const cal = new Calibrator({
    schema: 'trafficpulse.calibration/1',
    method: 'isotonic',
    classes: ['human_browser', 'ai_agent'],
    perClass: {
      human_browser: { x: [0, 1], y: [0, 1] },
      ai_agent: { x: [0, 1], y: [0, 1] },
    },
  });
  assert.throws(() => cal.apply([0.5, Number.NaN]), /finite/);
});

test('stableStringify produces identical output regardless of key order', () => {
  assert.strictEqual(
    stableStringify({ b: 2, a: { d: 4, c: 3 } }),
    stableStringify({ a: { c: 3, d: 4 }, b: 2 })
  );
});
