import { test, before, after } from 'node:test';
import assert from 'node:assert';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createJiti } from 'jiti';

const __dirname = dirname(fileURLToPath(import.meta.url));
if (!process.env.DATABASE_URL) process.env.DATABASE_URL = `file:${resolve(__dirname, '../dev.db')}`;
process.env.WEB_BOT_AUTH_NONCE_STORE = 'memory';
const jiti = createJiti(import.meta.url);
const { dbStore } = await jiti.import(resolve(__dirname, '../src/lib/db.ts'));
const { prisma } = await jiti.import(resolve(__dirname, '../src/lib/prisma.ts'));
const { RedisStreamQueue } = await jiti.import(resolve(__dirname, '../src/lib/queue.ts'));
const { processEvent } = await jiti.import(resolve(__dirname, '../src/lib/pipeline.ts'));
const { validateIngestPayload } = await jiti.import(resolve(__dirname, '../src/lib/validation.ts'));

const REDIS = process.env.REDIS_TEST_URL;
const skip = REDIS ? false : 'set REDIS_TEST_URL to run against a real Redis';
let site;

before(async () => {
  await prisma.site.deleteMany({ where: { domain: 'queue-pipeline.test' } });
  site = await dbStore.getOrCreateSite('queue-pipeline.test', 'Queue pipeline', false);
});
after(async () => {
  await prisma.event.deleteMany({ where: { siteId: site.id } });
  await prisma.session.deleteMany({ where: { siteId: site.id } });
  await prisma.reviewItem.deleteMany({ where: { siteId: site.id } });
  await prisma.site.deleteMany({ where: { id: site.id } });
});

async function until(fn, ms = 8000) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

test('a queued job goes through the real pipeline once, and a redelivery is a duplicate', { skip }, async () => {
  const v = validateIngestPayload(
    { siteId: site.id, path: '/docs', method: 'GET', timestamp: new Date().toISOString(), statusCode: 200 },
    'GPTBot/1.0'
  );
  assert.ok(v.data, 'payload validates');
  const stream = `tp:test:pipe${Date.now()}`;
  const q = new RedisStreamQueue({ url: REDIS, stream, deadStream: `${stream}:dead`, blockMs: 100, visibilityMs: 200 });
  const job = {
    requestId: 'r-pipe',
    site: { id: site.id, domain: site.domain, isDemo: false },
    keyed: true,
    payload: v.data,
    clientIp: '203.0.113.7',
    headerRecord: { accept: '*/*' },
  };
  const { idempotencyKey } = await q.enqueue(job);
  const results = [];
  q.start(async (j) => { results.push(await processEvent(j)); });
  assert.ok(await until(() => results.length === 1));
  assert.strictEqual(await prisma.event.count({ where: { siteId: site.id, idempotencyKey } }), 1);
  const stored = await prisma.event.findFirst({ where: { siteId: site.id, idempotencyKey } });
  assert.strictEqual(stored.ip, '203.0.113.0', 'the address is masked before storage');
  assert.strictEqual(results[0].isDuplicate, false);

  // The same job delivered again (at-least-once) must not create a second event
  await q.enqueue({ ...job, idempotencyKey });
  assert.ok(await until(() => results.length === 2));
  assert.strictEqual(results[1].isDuplicate, true);
  assert.strictEqual(await prisma.event.count({ where: { siteId: site.id, idempotencyKey } }), 1);
  await q.stop();
});

test('processEvent records the integration tier and the site report counts it', async () => {
  const base = { site: { id: site.id, domain: site.domain, isDemo: false }, clientIp: '198.51.100.4' };
  const mk = (ua) => validateIngestPayload({ siteId: site.id, path: '/t', method: 'GET' }, ua).data;
  const a = await processEvent({ ...base, requestId: 't1', keyed: false, payload: mk('Mozilla/5.0'), headerRecord: { accept: 'text/html' } });
  const b = await processEvent({ ...base, requestId: 't2', keyed: true, payload: mk('GPTBot/1.0'), headerRecord: { accept: '*/*' } });
  const c = await processEvent({
    ...base,
    requestId: 't3',
    keyed: true,
    payload: mk('python-requests/2.31'),
    headerRecord: { 'tp-edge': 'fastly', 'tp-ja4': 't13d1516h2_8daaf6152771_b0da82dd1658' },
  });
  const tier = async (id) => (await prisma.event.findUnique({ where: { id } })).integrationTier;
  assert.strictEqual(await tier(a.eventId), 1);
  assert.strictEqual(await tier(b.eventId), 2);
  assert.strictEqual(await tier(c.eventId), 3);
  const report = await dbStore.getIntegrationTiers(site.id, false);
  assert.deepStrictEqual(report.activeTiers, [1, 2, 3]);
  assert.strictEqual(report.strongestTier, 3);
});
