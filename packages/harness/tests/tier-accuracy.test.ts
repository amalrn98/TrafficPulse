import { test } from 'node:test';
import assert from 'node:assert';
import { HarnessRecord } from '../src/dataset';
import { renderTierAccuracy, tierAccuracy, wilson } from '../src/tier-accuracy';

const pred = (actorType: string) => ({ actorType, actorFamily: 'x', verificationStatus: 'inferred', confidence: 0.5, reasonCodes: [], evidence: [], referralType: 'direct' });

function rec(cellId: string, truth: string, mw: string, sensor: string | null, combined: string, provenance: HarnessRecord['provenance'] = 'simulated'): HarnessRecord {
  return {
    schema: 'trafficpulse.harness.event/1',
    runId: 'r',
    cellId,
    visitId: `${cellId}-${Math.random()}`,
    recordedAt: '2026-12-06T00:00:00Z',
    provenance,
    label: { vendor: 'v', family: 'f', mode: 'user_fetch', platform: 'server', actorType: truth as never, runsJs: sensor !== null, basis: 'documented' as never },
    network: { ipSynthetic: true, networkType: 'unknown' },
    tiers: { middleware: { payload: {} }, browser_sensor: sensor === null ? null : { payload: {} } } as never,
    predictions: { middleware: pred(mw), ...(sensor === null ? {} : { browser_sensor: pred(sensor) }), combined: pred(combined) } as never,
    classifierVersion: 'test',
  };
}

test('tier accuracy: a missed event counts against "of all" but not "of seen"', () => {
  const rows = [
    rec('a', 'ai_agent', 'ai_agent', null, 'ai_agent'),
    rec('a', 'ai_agent', 'unknown', null, 'unknown'),
    rec('b', 'human_browser', 'human_browser', 'human_browser', 'human_browser'),
    rec('b', 'human_browser', 'ai_agent', 'human_browser', 'human_browser'),
  ];
  const rep = tierAccuracy(rows);
  const all = rep.groups.find((g) => g.provenance === 'simulated' && g.actorType === 'all')!;
  assert.deepStrictEqual([all.tiers.tier1.seen, all.tiers.tier1.correct], [2, 2]);
  assert.strictEqual(all.tiers.tier1.events, 4);
  assert.deepStrictEqual([all.tiers.tier2.correct, all.tiers.tier2.unknown, all.tiers.tier2.wrong], [2, 1, 1]);
  assert.strictEqual(all.tiers.tier1_2.correct, 3);
  // Cells: a has 1 of 2 correct in Tier 2 (not a majority), b has 1 of 2.
  assert.strictEqual(all.tiers.tier2.cellsCorrect, 0);
  assert.strictEqual(all.tiers.tier1_2.cellsCorrect, 1);
  const agents = rep.groups.find((g) => g.actorType === 'ai_agent')!;
  assert.strictEqual(agents.tiers.tier1.seen, 0);
  // With no sensor event, a site with both tiers keeps the server label.
  const noJs = tierAccuracy([{ ...rec('c', 'ai_agent', 'ai_agent', null, 'x'), predictions: { middleware: pred('ai_agent') } as never }]);
  assert.strictEqual(noJs.groups[0].tiers.tier1_2.correct, 1);
});

test('tier accuracy: provenances are reported apart, real agents first, and synthetic data is labeled', () => {
  const rows = [rec('a', 'ai_agent', 'ai_agent', null, 'ai_agent'), rec('r', 'ai_agent', 'unknown', null, 'unknown', 'real_agent')];
  const rep = tierAccuracy(rows);
  assert.deepStrictEqual([...new Set(rep.groups.map((g) => g.provenance))], ['real_agent', 'simulated']);
  const md = renderTierAccuracy(tierAccuracy([rows[0]]));
  assert.match(md, /No real-agent events/);
  assert.match(md, /Tier 3.*is not measured/);
  assert.doesNotMatch(renderTierAccuracy(rep), /No real-agent events/);
});

test('wilson interval', () => {
  const [lo, hi] = wilson(8, 10);
  assert.ok(lo > 0.44 && lo < 0.5 && hi > 0.94 && hi < 0.97);
  assert.ok(Number.isNaN(wilson(0, 0)[0]));
});
