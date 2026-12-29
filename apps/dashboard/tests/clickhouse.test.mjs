import { test } from 'node:test';
import assert from 'node:assert';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import http from 'node:http';
import { createJiti } from 'jiti';

const __dirname = dirname(fileURLToPath(import.meta.url));
const jiti = createJiti(import.meta.url);
const { ClickHouseSink, createTableSql, rowFromEvent, sinkFromEnv, chTime } = await jiti.import(resolve(__dirname, '../src/lib/clickhouse.ts'));

function row(i) {
  return rowFromEvent(
    { id: `e${i}`, siteId: 's1', timestamp: new Date('2026-01-01T00:00:00Z'), path: '/', method: 'GET', ip: '203.0.113.0', isDemo: false, asn: 15169, ja4: 'x', tlsVersion: '1.3', alpn: 'h2' },
    { eventId: `e${i}`, isDuplicate: false, actorType: 'ai_agent', verificationStatus: 'verified', category: 'ai_agent', confidence: 0.9, inAppBrowser: false }
  );
}

function server(handler) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ url: decodeURIComponent(req.url), headers: req.headers, body });
      handler(seen, res);
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, seen, url: `http://127.0.0.1:${srv.address().port}` })));
}

test('creates the table once, then inserts JSONEachRow batches with credentials', async () => {
  const { srv, seen, url } = await server((_s, res) => res.end('Ok.'));
  const sink = new ClickHouseSink({ url, user: 'u', password: 'p', batchSize: 2, flushMs: 50, retentionDays: 30 });
  sink.add(row(1));
  sink.add(row(2));
  await sink.flush();
  const inserts = seen.filter((r) => r.url.includes('INSERT INTO trafficpulse.events FORMAT JSONEachRow'));
  assert.strictEqual(inserts.length, 1);
  const lines = inserts[0].body.split('\n').map((l) => JSON.parse(l));
  assert.deepStrictEqual(lines.map((l) => l.event_id), ['e1', 'e2']);
  assert.strictEqual(lines[0].ip_masked, '203.0.113.0');
  assert.ok(seen.some((r) => r.url.includes('CREATE TABLE IF NOT EXISTS') && r.url.includes('INTERVAL 30 DAY')));
  assert.strictEqual(inserts[0].headers['x-clickhouse-user'], 'u');
  assert.strictEqual(inserts[0].headers['x-clickhouse-key'], 'p');
  sink.add(row(3));
  await sink.flush();
  assert.strictEqual(seen.filter((r) => r.url.includes('CREATE TABLE')).length, 1, 'table is created once');
  srv.closeAllConnections?.(); srv.close();
});

test('rows stay buffered when the insert fails and go out on the next flush', async () => {
  let fail = true;
  const { srv, seen, url } = await server((_s, res) => {
    if (fail && _s[_s.length - 1].url.includes('INSERT')) {
      res.statusCode = 500;
      res.end('down');
    } else res.end('Ok.');
  });
  const sink = new ClickHouseSink({ url, batchSize: 100, flushMs: 10_000 });
  sink.add(row(1));
  await sink.flush();
  assert.strictEqual(sink.buffered, 1);
  fail = false;
  await sink.flush();
  assert.strictEqual(sink.buffered, 0);
  assert.ok(seen.filter((r) => r.url.includes('INSERT')).length >= 2);
  srv.closeAllConnections?.(); srv.close();
});

test('the buffer is bounded and drops the oldest rows', () => {
  const sink = new ClickHouseSink({ url: 'http://127.0.0.1:1', maxBuffer: 3, batchSize: 1000, flushMs: 60_000 });
  for (let i = 0; i < 5; i++) sink.add(row(i));
  assert.strictEqual(sink.buffered, 3);
  assert.strictEqual(sink.dropped, 2);
});

test('the table TTL follows the retention days, names are validated, and it is off without a URL', () => {
  assert.ok(createTableSql('d', 't', 45).includes('INTERVAL 45 DAY'));
  assert.ok(!createTableSql('d', 't', 0).includes('TTL'));
  assert.throws(() => new ClickHouseSink({ url: 'http://x', table: 'a; DROP TABLE b' }));
  assert.strictEqual(sinkFromEnv({}), undefined);
});

test('the row has no raw IP or header fields', () => {
  const keys = Object.keys(row(1));
  assert.ok(!keys.some((k) => /^(ip|user_agent|headers|referer)$/.test(k)));
});

test('timestamps use the format ClickHouse parses by default', () => {
  assert.strictEqual(chTime(new Date('2026-01-01T00:00:00.123Z')), '2026-01-01 00:00:00.123');
  assert.strictEqual(row(1).ts, '2026-01-01 00:00:00.000');
});

test('the TTL is set on every start and a site can be deleted', async () => {
  const { srv, seen, url } = await server((_s, res) => res.end('Ok.'));
  const sink = new ClickHouseSink({ url, retentionDays: 20, batchSize: 1 });
  sink.add(row(1));
  await sink.flush();
  assert.ok(seen.some((r) => r.url.includes('MODIFY TTL') && r.url.includes('INTERVAL 20 DAY')));
  sink.add({ ...row(2), site_id: 'gone' });
  await sink.deleteSite('gone');
  assert.ok(seen.some((r) => r.url.includes("DELETE WHERE site_id = 'gone'")));
  await assert.rejects(() => sink.deleteSite("x' OR 1=1 --"));
  srv.closeAllConnections?.(); srv.close();
});
