import { test, before, after } from 'node:test';
import assert from 'node:assert';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createJiti } from 'jiti';

const __dirname = dirname(fileURLToPath(import.meta.url));
if (!process.env.DATABASE_URL) process.env.DATABASE_URL = `file:${resolve(__dirname, '../dev.db')}`;
const jiti = createJiti(import.meta.url, { alias: { '@': resolve(__dirname, '../src') } });

const { metricsRegistry } = await jiti.import(resolve(__dirname, '../src/lib/metrics.ts'));
const { logger } = await jiti.import(resolve(__dirname, '../src/lib/logger.ts'));
const { createLiveStream, publishEventStored } = await jiti.import(resolve(__dirname, '../src/lib/live.ts'));
const { ClickHouseSink } = await jiti.import(resolve(__dirname, '../src/lib/clickhouse.ts'));
const { dbStore, TrafficPulseDb } = await jiti.import(resolve(__dirname, '../src/lib/db.ts'));
const { prisma } = await jiti.import(resolve(__dirname, '../src/lib/prisma.ts'));
const { parseRule } = await jiti.import(resolve(__dirname, '../src/lib/alerts.ts'));
const analyticsRoute = await jiti.import(resolve(__dirname, '../src/app/api/v1/analytics/route.ts'));
const eventsRoute = await jiti.import(resolve(__dirname, '../src/app/api/v1/events/route.ts'));

let site;
let siteApiKey;

before(async () => {
  await prisma.site.deleteMany({ where: { domain: 'audit-fixes.example' } });
  const created = await dbStore.getOrCreateSiteWithStatus('audit-fixes.example', 'Audit Fixes', false);
  site = created.site;
  siteApiKey = created.site.apiKey;
});

after(async () => {
  if (site) {
    await prisma.event.deleteMany({ where: { siteId: site.id } });
    await prisma.session.deleteMany({ where: { siteId: site.id } });
    await prisma.site.deleteMany({ where: { id: site.id } });
  }
  await prisma.$disconnect();
});

test('metrics escapes backslashes, quotes, and newlines in Prometheus labels and guards histograms', () => {
  metricsRegistry.recordIngestRequest('success', 'bad"site\\name\nline');
  metricsRegistry.recordDbLatencyMs(Number.NaN);
  metricsRegistry.recordDbLatencyMs(-5);
  const output = metricsRegistry.renderPrometheus();
  assert.ok(output.includes('bad\\"site\\\\name\\nline'));
  assert.ok(!output.includes('NaN'));
});

test('logger handles circular references, depth limits, array caps, and strips URL queries and fragments', () => {
  const circular = { name: 'root' };
  circular.self = circular;
  circular.items = Array.from({ length: 120 }, (_, i) => i);
  circular.url = 'https://user:pass@example.com/path?secret=123#frag';
  let deep = { value: 'leaf' };
  for (let i = 0; i < 10; i++) deep = { child: deep };
  circular.deep = deep;

  const lines = [];
  const orig = console.log;
  console.log = (line) => lines.push(String(line));
  try {
    logger.info('audit test', circular);
  } finally {
    console.log = orig;
  }
  assert.strictEqual(lines.length, 1);
  assert.ok(!lines[0].includes('secret=123'));
  assert.ok(!lines[0].includes('user:pass'));
  assert.ok(!lines[0].includes('#frag'));
});

test('live stream cleans up immediately when aborted before start finishes', async () => {
  const controller = new AbortController();
  controller.abort();
  let closed = false;
  const stream = createLiveStream({
    siteId: 'site_cancel_test',
    signal: controller.signal,
    pollMs: 50,
    debounceMs: 20,
    maxLifeMs: 500,
    getLatest: async () => null,
    onClose: () => { closed = true; },
  });
  const reader = stream.getReader();
  const { done } = await reader.read();
  assert.strictEqual(done, true);
  assert.strictEqual(closed, true);
  publishEventStored('site_cancel_test');
});

test('ClickHouseSink deleteSite does not drop queued events for another site', async () => {
  const sink = new ClickHouseSink(
    { url: 'http://127.0.0.1:1', database: 'tp', table: 'events', allowHttp: true, flushMs: 60_000 },
    async () => new Response('', { status: 200 })
  );
  sink.add({
    id: 'e1', site_id: 'site_a', ts: '2026-12-29 00:00:00.000', path: '/', method: 'GET',
    actor_type: 'human_browser', actor_name: 'Browser', activity_type: 'page_view',
    verification_status: 'inferred', confidence: 0.9, evidence: '[]', traffic_category: 'human',
    user_agent: 'Mozilla/5.0', ip: '203.0.113.0', is_demo: 0,
  });
  sink.add({
    id: 'e2', site_id: 'site_b', ts: '2026-12-29 00:00:00.000', path: '/', method: 'GET',
    actor_type: 'human_browser', actor_name: 'Browser', activity_type: 'page_view',
    verification_status: 'inferred', confidence: 0.9, evidence: '[]', traffic_category: 'human',
    user_agent: 'Mozilla/5.0', ip: '203.0.113.0', is_demo: 0,
  });
  await sink.deleteSite('site_a');
  assert.strictEqual(sink.buffered, 1);
});

test('per-key scrypt API key hashes verify with siteId hint and legacy scrypt fails closed without API_KEY_SALT in production', async () => {
  assert.ok(siteApiKey);
  const row = await prisma.site.findUnique({ where: { id: site.id } });
  assert.strictEqual(row.apiKey, null);
  assert.ok(row.keyHash.startsWith('scrypt$'));

  const found = await dbStore.getSiteByApiKey(siteApiKey, site.id);
  assert.strictEqual(found?.id, site.id);

  const prevEnv = process.env.NODE_ENV;
  const prevSalt = process.env.API_KEY_SALT;
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.API_KEY_SALT;
    await assert.rejects(
      () => TrafficPulseDb.hashApiKeyAsync('tp_live_missing_salt'),
      /API_KEY_SALT/
    );
    assert.throws(
      () => TrafficPulseDb.hashApiKey('tp_live_missing_salt_sync'),
      /API_KEY_SALT/
    );
  } finally {
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
    if (prevSalt === undefined) delete process.env.API_KEY_SALT;
    else process.env.API_KEY_SALT = prevSalt;
  }
});

test('alerts parseRule rejects non-numeric string coercion', () => {
  const res = parseRule({
    name: 'Strict numbers',
    kind: 'count',
    windowMin: '60',
    threshold: 10,
    url: 'https://hooks.example.com/alert',
    format: 'json',
  });
  assert.strictEqual(res.ok, false);
});

test('analytics route returns 404 for unknown siteId and 400 for malformed DELETE siteId', async () => {
  const prevKey = process.env.ADMIN_API_KEY;
  try {
    process.env.ADMIN_API_KEY = 'test-admin-secret-key';
    const getRes = await analyticsRoute.GET(new Request('http://127.0.0.1:3000/api/v1/analytics?siteId=site_missing_404', {
      headers: { 'X-Admin-Key': 'test-admin-secret-key' },
    }));
    assert.strictEqual(getRes.status, 404);

    const delRes = await analyticsRoute.DELETE(new Request('http://127.0.0.1:3000/api/v1/analytics?siteId=../bad', {
      method: 'DELETE',
      headers: { 'X-Admin-Key': 'test-admin-secret-key' },
    }));
    assert.strictEqual(delRes.status, 400);
  } finally {
    if (prevKey === undefined) delete process.env.ADMIN_API_KEY;
    else process.env.ADMIN_API_KEY = prevKey;
  }
});

test('POST /api/v1/events returns minimal response to unkeyed browser beacons and full fields to keyed callers', async () => {
  const browserRes = await eventsRoute.POST(new Request('http://127.0.0.1:3000/api/v1/events', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://audit-fixes.example',
      'User-Agent': 'Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36',
    },
    body: JSON.stringify({
      siteId: site.id,
      idempotencyKey: `unkeyed_${Date.now()}`,
      path: '/',
      method: 'GET',
      timestamp: new Date().toISOString(),
    }),
  }));
  assert.strictEqual(browserRes.status, 201);
  const browserJson = await browserRes.json();
  assert.deepStrictEqual(Object.keys(browserJson).sort(), ['eventId', 'success']);

  const keyedRes = await eventsRoute.POST(new Request('http://127.0.0.1:3000/api/v1/events', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': siteApiKey,
    },
    body: JSON.stringify({
      siteId: site.id,
      idempotencyKey: `keyed_${Date.now()}`,
      path: '/robots.txt',
      method: 'GET',
      userAgent: 'GPTBot/1.2',
      timestamp: new Date().toISOString(),
    }),
  }));
  assert.strictEqual(keyedRes.status, 201);
  const keyedJson = await keyedRes.json();
  assert.strictEqual(keyedJson.success, true);
  assert.ok(keyedJson.actorType);
  assert.ok(keyedJson.verificationStatus);
});
