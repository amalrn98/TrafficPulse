import { test } from 'node:test';
import assert from 'node:assert';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createJiti } from 'jiti';

const __dirname = dirname(fileURLToPath(import.meta.url));
const jiti = createJiti(import.meta.url);
const { createLiveStream, publishEventStored, sseFrame } = await jiti.import(resolve(__dirname, '../src/lib/live.ts'));
const { integrationTierFor, buildTierReport } = await jiti.import(resolve(__dirname, '../src/lib/tiers.ts'));

async function collect(stream, ms) {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let out = '';
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const r = await Promise.race([reader.read(), new Promise((res) => setTimeout(() => res(null), end - Date.now()))]);
    if (!r || r.done) break;
    out += dec.decode(r.value);
  }
  reader.releaseLock();
  return out;
}

test('tier: no API key is Tier 1, API key is Tier 2, API key with JA4 or JA3 is Tier 3', () => {
  assert.strictEqual(integrationTierFor(false), 1);
  assert.strictEqual(integrationTierFor(false, { ja4: 'x' }), 1, 'a keyless event never counts as Tier 3');
  assert.strictEqual(integrationTierFor(true), 2);
  assert.strictEqual(integrationTierFor(true, {}), 2, 'TLS version or ALPN alone is not Tier 3');
  assert.strictEqual(integrationTierFor(true, { ja4: 't13d1516h2_8daaf6152771_b0da82dd1658' }), 3);
  assert.strictEqual(integrationTierFor(true, { ja3: 'a'.repeat(32) }), 3);
});

test('tier report counts per tier, keeps unrecorded events apart and names the strongest tier', () => {
  const r = buildTierReport(
    [
      { tier: 1, events: 10, lastSeen: new Date('2026-01-01T00:00:00Z') },
      { tier: 2, events: 4, lastSeen: '2026-01-02T00:00:00Z' },
      { tier: null, events: 7, lastSeen: null },
      { tier: 9, events: 1, lastSeen: null },
    ],
    7
  );
  assert.deepStrictEqual(r.activeTiers, [1, 2]);
  assert.strictEqual(r.strongestTier, 2);
  assert.strictEqual(r.unrecorded, 8);
  assert.strictEqual(r.tiers.find((t) => t.tier === 3).events, 0);
  assert.strictEqual(r.tiers.find((t) => t.tier === 2).lastSeen, '2026-01-02T00:00:00.000Z');
  assert.strictEqual(buildTierReport([], 7).strongestTier, null);
});

test('live stream: ready, then one debounced notice for several stored events of its site only', async () => {
  const ac = new AbortController();
  const s = createLiveStream({ siteId: 's1', latest: async () => 'a', pollMs: 60_000, debounceMs: 50, signal: ac.signal });
  const p = collect(s, 400);
  await new Promise((r) => setTimeout(r, 30));
  publishEventStored('s1');
  publishEventStored('s1');
  publishEventStored('other');
  const out = await p;
  ac.abort();
  assert.ok(out.includes('event: ready'));
  assert.strictEqual((out.match(/event: changed/g) || []).length, 1);
  assert.ok(!out.includes('"other"'));
});

test('live stream: a change seen by the periodic check (another instance) produces a notice', async () => {
  const ac = new AbortController();
  let v = 'a';
  const s = createLiveStream({ siteId: 's2', latest: async () => v, pollMs: 50, debounceMs: 10, signal: ac.signal });
  const p = collect(s, 300);
  await new Promise((r) => setTimeout(r, 80));
  v = 'b';
  const out = await p;
  ac.abort();
  assert.ok(out.includes('"reason":"poll"'));
});

test('live stream: closes and calls onClose on abort and at its maximum lifetime', async () => {
  let closed = 0;
  const ac = new AbortController();
  const s = createLiveStream({ siteId: 's3', latest: async () => null, signal: ac.signal, onClose: () => closed++ });
  const p = collect(s, 200);
  setTimeout(() => ac.abort(), 30);
  await p;
  assert.strictEqual(closed, 1);
  const s2 = createLiveStream({ siteId: 's3', latest: async () => null, maxLifetimeMs: 50, onClose: () => closed++ });
  const out = await collect(s2, 300);
  assert.ok(out.includes('event: reconnect'));
  assert.strictEqual(closed, 2);
});

test('sse frames carry one JSON line', () => {
  assert.strictEqual(sseFrame('changed', { a: 1 }), 'event: changed\ndata: {"a":1}\n\n');
});
