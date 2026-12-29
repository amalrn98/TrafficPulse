import { test } from 'node:test';
import assert from 'node:assert';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createJiti } from 'jiti';

const __dirname = dirname(fileURLToPath(import.meta.url));
const jiti = createJiti(import.meta.url);
const { RedisStreamQueue, queueFromEnv, QueueFullError } = await jiti.import(resolve(__dirname, '../src/lib/queue.ts'));
const { RespClient } = await jiti.import(resolve(__dirname, '../src/lib/redis.ts'));

const REDIS = process.env.REDIS_TEST_URL;
const skip = REDIS ? false : 'set REDIS_TEST_URL to run against a real Redis';

let n = 0;
function job(tag) {
  return {
    requestId: `r-${tag}`,
    site: { id: 'site1', isDemo: false },
    keyed: true,
    payload: { siteId: 'site1', path: '/', tag },
    clientIp: '203.0.113.9',
    headerRecord: { 'user-agent': 'x' },
  };
}
function mk(extra = {}) {
  const id = `${Date.now()}${n++}`;
  return new RedisStreamQueue({
    url: REDIS,
    stream: `tp:test:${id}`,
    deadStream: `tp:test:${id}:dead`,
    blockMs: 100,
    visibilityMs: 150,
    ...extra,
  });
}
async function until(fn, ms = 5000) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}
async function cleanup(q, ...keys) {
  const c = new RespClient(REDIS);
  await c.command(['DEL', q.opts.stream, q.opts.deadStream, ...keys]);
  c.close();
}

test('queueFromEnv is off unless INGEST_MODE=queue and REDIS_URL is set', () => {
  assert.strictEqual(queueFromEnv({}), undefined);
  assert.strictEqual(queueFromEnv({ INGEST_MODE: 'inline', REDIS_URL: 'redis://x' }), undefined);
  assert.strictEqual(queueFromEnv({ INGEST_MODE: 'queue' }), undefined);
  assert.ok(queueFromEnv({ INGEST_MODE: 'queue', REDIS_URL: 'redis://127.0.0.1:1' }));
});

test('enqueue throws when Redis is unreachable', async () => {
  const q = new RedisStreamQueue({ url: 'redis://127.0.0.1:1' }, new RespClient('redis://127.0.0.1:1', { timeoutMs: 100, connectTimeoutMs: 100 }));
  await assert.rejects(() => q.enqueue(job('a')));
});

test('jobs are processed once, acknowledged and removed from the stream', { skip }, async () => {
  const q = mk();
  const seen = [];
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push((await q.enqueue(job(`j${i}`))).idempotencyKey);
  assert.strictEqual(new Set(ids).size, 5, 'each job gets its own idempotency key');
  q.start(async (j) => { seen.push(j); });
  assert.ok(await until(() => seen.length === 5));
  await new Promise((r) => setTimeout(r, 200));
  assert.strictEqual(seen.length, 5, 'no duplicates');
  assert.ok(seen.every((j) => j.idempotencyKey && j.clientIp === '203.0.113.9'));
  const c = new RespClient(REDIS);
  assert.strictEqual(await c.command(['XLEN', q.opts.stream]), 0, 'finished jobs are deleted');
  c.close();
  await q.stop();
  await cleanup(q);
});

test('an existing idempotency key is kept', { skip }, async () => {
  const q = mk();
  const out = await q.enqueue({ ...job('k'), idempotencyKey: 'mine' });
  assert.strictEqual(out.idempotencyKey, 'mine');
  await q.stop();
  await cleanup(q);
});

test('a failing job is retried and then succeeds', { skip }, async () => {
  const q = mk();
  let calls = 0;
  await q.enqueue(job('retry'));
  q.start(async () => {
    calls += 1;
    if (calls < 3) throw new Error('boom');
  });
  assert.ok(await until(() => calls >= 3, 8000));
  const c = new RespClient(REDIS);
  assert.ok(await until(async () => (await c.command(['XLEN', q.opts.stream])) === 0));
  c.close();
  await q.stop();
  await cleanup(q);
});

test('a job that keeps failing is dead-lettered without the address or headers', { skip }, async () => {
  const q = mk({ maxDeliveries: 2 });
  await q.enqueue(job('dead'));
  q.start(async () => { throw new Error('always'); });
  const c = new RespClient(REDIS);
  assert.ok(await until(async () => (await c.command(['XLEN', q.opts.deadStream])) === 1, 10000));
  const dead = JSON.stringify(await c.command(['XRANGE', q.opts.deadStream, '-', '+']));
  assert.ok(dead.includes('max_deliveries'));
  assert.ok(!dead.includes('203.0.113.9'), 'no IP in the dead-letter stream');
  assert.ok(!dead.includes('user-agent'));
  assert.strictEqual(await c.command(['XLEN', q.opts.stream]), 0);
  c.close();
  await q.stop();
  await cleanup(q);
});

test('a message left pending by a crashed worker is reclaimed by another', { skip }, async () => {
  const stream = `tp:test:crash${Date.now()}`;
  const common = { url: REDIS, stream, deadStream: `${stream}:dead`, blockMs: 100, visibilityMs: 150 };
  const a = new RedisStreamQueue({ ...common, consumer: 'a' });
  await a.enqueue(job('crash'));
  // Worker A reads the message and never acknowledges it
  const c = new RespClient(REDIS);
  await c.command(['XGROUP', 'CREATE', stream, a.opts.group, '0', 'MKSTREAM']).catch(() => {});
  const got = await c.command(['XREADGROUP', 'GROUP', a.opts.group, 'a', 'COUNT', 1, 'STREAMS', stream, '>']);
  assert.ok(Array.isArray(got));
  const b = new RedisStreamQueue({ ...common, consumer: 'b' });
  const seen = [];
  b.start(async (j) => { seen.push(j.requestId); });
  assert.ok(await until(() => seen.length === 1, 8000));
  assert.deepStrictEqual(seen, ['r-crash']);
  c.close();
  await a.stop();
  await b.stop();
  await cleanup(a);
});

test('enqueue refuses when the stream is at maxLength', { skip }, async () => {
  const q = mk({ maxLength: 2 });
  await q.enqueue(job('1'));
  await q.enqueue(job('2'));
  await new Promise((r) => setTimeout(r, 1100)); // length cache is one second
  await assert.rejects(() => q.enqueue(job('3')), QueueFullError);
  await q.stop();
  await cleanup(q);
});
