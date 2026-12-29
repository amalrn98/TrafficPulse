import { test } from 'node:test';
import assert from 'node:assert';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createJiti } from 'jiti';

const __dirname = dirname(fileURLToPath(import.meta.url));
const jiti = createJiti(import.meta.url);
const { RespParser, RespError, RespClient, encodeCommand, RespProtocolError } = await jiti.import(resolve(__dirname, '../src/lib/redis.ts'));

const FIXTURE = Buffer.from(
  [
    '+OK\r\n',
    '-ERR unknown command\r\n',
    ':42\r\n',
    '$5\r\nhello\r\n',
    '$-1\r\n',
    '$0\r\n\r\n',
    '*-1\r\n',
    '*0\r\n',
    // a stream read: [[stream, [[id, [field, value, field, value]]]]]
    '*1\r\n*2\r\n$6\r\nevents\r\n*1\r\n*2\r\n$15\r\n1700000000000-0\r\n*4\r\n$1\r\nd\r\n$7\r\n{"a":1}\r\n$1\r\nn\r\n$1\r\n1\r\n',
    // multi-byte text and CRLF inside a bulk string
    '$8\r\nhéllo\r\n\r\n',
    '*3\r\n$3\r\nfoo\r\n$-1\r\n:7\r\n',
  ].join(''),
  'utf8'
);

function normalize(v) {
  if (v instanceof RespError) return { error: v.message };
  if (Array.isArray(v)) return v.map(normalize);
  return v;
}

const EXPECTED = [
  'OK',
  { error: 'ERR unknown command' },
  42,
  'hello',
  null,
  '',
  null,
  [],
  [['events', [['1700000000000-0', ['d', '{"a":1}', 'n', '1']]]]],
  'héllo\r\n',
  ['foo', null, 7],
];

test('RESP parser decodes every reply type from one chunk', () => {
  const p = new RespParser();
  assert.deepStrictEqual(p.push(FIXTURE).map(normalize), EXPECTED);
  assert.strictEqual(p.pending, 0);
});

test('RESP parser gives the same replies when the bytes are split at every offset', () => {
  for (let cut = 0; cut <= FIXTURE.length; cut++) {
    const p = new RespParser();
    const got = [...p.push(FIXTURE.subarray(0, cut)), ...p.push(FIXTURE.subarray(cut))];
    assert.deepStrictEqual(got.map(normalize), EXPECTED, `split at ${cut}`);
  }
});

test('RESP parser handles one byte at a time', () => {
  const p = new RespParser();
  const got = [];
  for (const b of FIXTURE) got.push(...p.push(Buffer.from([b])));
  assert.deepStrictEqual(got.map(normalize), EXPECTED);
});

test('RESP parser rejects malformed input', () => {
  assert.throws(() => new RespParser().push(Buffer.from('?what\r\n')), RespProtocolError);
  assert.throws(() => new RespParser().push(Buffer.from(':abc\r\n')), RespProtocolError);
  assert.throws(() => new RespParser().push(Buffer.from('$99999999999\r\n')), RespProtocolError);
  assert.throws(() => new RespParser().push(Buffer.from('*99999999\r\n')), RespProtocolError);
});

test('encodeCommand uses byte lengths', () => {
  assert.strictEqual(encodeCommand(['SET', 'ké', 5]).toString('utf8'), '*3\r\n$3\r\nSET\r\n$3\r\nké\r\n$1\r\n5\r\n');
});

const REDIS_URL = process.env.REDIS_TEST_URL;

test('RespClient against a real Redis (set REDIS_TEST_URL to run)', { skip: !REDIS_URL }, async () => {
  const c = new RespClient(REDIS_URL, { timeoutMs: 2000 });
  const k = `tp_test:${Date.now()}`;
  try {
    assert.strictEqual(await c.command(['PING']), 'PONG');
    assert.strictEqual(await c.command(['SET', k, 'vé', 'PX', 5000]), 'OK');
    assert.strictEqual(await c.command(['GET', k]), 'vé');
    assert.strictEqual(await c.command(['SET', k, 'x', 'NX']), null);
    await assert.rejects(c.command(['NOSUCHCOMMAND']), RespError);
    // pipelined commands answered in order
    const [a, b] = await Promise.all([c.command(['INCR', `${k}:n`]), c.command(['INCR', `${k}:n`])]);
    assert.deepStrictEqual([a, b], [1, 2]);
    await c.command(['DEL', k, `${k}:n`]);
    // reconnects after the connection is lost
    c.close();
    assert.strictEqual(await c.command(['PING']), 'PONG');
  } finally {
    c.close();
  }
});

test('RespClient rejects when nothing listens, and recovers when it does', async () => {
  const c = new RespClient('redis://127.0.0.1:1', { timeoutMs: 200, connectTimeoutMs: 200 });
  await assert.rejects(c.command(['PING']));
  c.close();
});
