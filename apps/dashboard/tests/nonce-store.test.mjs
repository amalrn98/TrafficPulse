import { test } from 'node:test';
import assert from 'node:assert';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createJiti } from 'jiti';

const __dirname = dirname(fileURLToPath(import.meta.url));
const jiti = createJiti(import.meta.url);
const { RedisNonceStore } = await jiti.import(resolve(__dirname, '../src/lib/redis-nonce-store.ts'));
const { RespClient } = await jiti.import(resolve(__dirname, '../src/lib/redis.ts'));
const { MemoryNonceStore } = await jiti.import(resolve(__dirname, '../../../packages/classifier/src/server/web-bot-auth.ts'));

test('MemoryNonceStore: replay, retry of the same event, expiry and capacity', async () => {
  const s = new MemoryNonceStore(2);
  assert.strictEqual(await s.claim('a', 10_000, 'e1', 1000), 'new');
  assert.strictEqual(await s.claim('a', 10_000, 'e1', 1000), 'same_event');
  assert.strictEqual(await s.claim('a', 10_000, 'e2', 1000), 'replay');
  assert.strictEqual(await s.claim('a', 20_000, 'e2', 10_001), 'new', 'an expired entry is reused');
  await s.claim('b', 20_000, 'e3', 1000);
  await s.claim('c', 20_000, 'e4', 1000); // drops the oldest
  assert.strictEqual(await s.claim('a', 20_000, 'e9', 1000), 'new');
  assert.strictEqual(await new MemoryNonceStore(0).claim('a', 10_000, 'e1', 1000), 'new', 'capacity 0 turns tracking off');
});

test('RedisNonceStore falls back to its in-memory table when Redis is down', async () => {
  const s = new RedisNonceStore('redis://127.0.0.1:1', 'tp:test:', 10, new RespClient('redis://127.0.0.1:1', { timeoutMs: 100, connectTimeoutMs: 100 }));
  const now = Date.now();
  assert.strictEqual(await s.claim('n1', now + 60_000, 'e1', now), 'new');
  assert.strictEqual(await s.claim('n1', now + 60_000, 'e1', now), 'same_event');
  assert.strictEqual(await s.claim('n1', now + 60_000, 'e2', now), 'replay');
  s.close();
});

const REDIS_URL = process.env.REDIS_TEST_URL;

test('RedisNonceStore shares nonces between two instances (set REDIS_TEST_URL to run)', { skip: !REDIS_URL }, async () => {
  const prefix = `tp:test:${Date.now()}:`;
  const a = new RedisNonceStore(REDIS_URL, prefix);
  const b = new RedisNonceStore(REDIS_URL, prefix);
  const now = Date.now();
  try {
    assert.strictEqual(await a.claim('agent\nkey\nnonce-1', now + 30_000, 'evt-1', now), 'new');
    assert.strictEqual(await b.claim('agent\nkey\nnonce-1', now + 30_000, 'evt-2', now), 'replay', 'a replay on another instance is caught');
    assert.strictEqual(await b.claim('agent\nkey\nnonce-1', now + 30_000, 'evt-1', now), 'same_event', 'a retry of the first event is not a replay');
    assert.strictEqual(await b.claim('agent\nkey\nnonce-1', now + 30_000, undefined, now), 'replay');
    // The entry expires with the signature
    assert.strictEqual(await a.claim('agent\nkey\nshort', now + 1100, 'evt-1', now), 'new');
    await new Promise((r) => setTimeout(r, 1300));
    assert.strictEqual(await b.claim('agent\nkey\nshort', now + 5000, 'evt-2', Date.now()), 'new');
  } finally {
    a.close();
    b.close();
  }
});
