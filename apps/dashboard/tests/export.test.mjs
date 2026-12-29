import { test, before, after } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createJiti } from 'jiti';

const __dirname = dirname(fileURLToPath(import.meta.url));
if (!process.env.DATABASE_URL) process.env.DATABASE_URL = `file:${resolve(__dirname, '../dev.db')}`;
const jiti = createJiti(import.meta.url, { alias: { '@': resolve(__dirname, '../src') } });
const { signV4, sha256Hex } = await jiti.import(resolve(__dirname, '../src/lib/sigv4.ts'));
const exp = await jiti.import(resolve(__dirname, '../src/lib/export.ts'));
const { prisma } = await jiti.import(resolve(__dirname, '../src/lib/prisma.ts'));
const { dbStore } = await jiti.import(resolve(__dirname, '../src/lib/db.ts'));
const route = await jiti.import(resolve(__dirname, '../src/app/api/v1/export/events/route.ts'));

const ADMIN = 'test-admin-key-for-export-tests-0123456789';
const saved = process.env.ADMIN_API_KEY;
let site;
const H = 3600_000;
// Recent hours: the retention test in another file prunes events older than 90 days.
const base = Math.floor(Date.now() / 3600_000) * 3600_000 - 6 * 3600_000;
const iso = new Date(base).toISOString();

before(async () => {
  process.env.ADMIN_API_KEY = ADMIN;
  await prisma.site.deleteMany({ where: { domain: 'export-a.test' } });
  site = await dbStore.getOrCreateSite('export-a.test', 'Export', false);
  const rows = [
    { t: base + 60_000, path: '/a', ua: 'Mozilla/5.0', cat: 'human', actor: 'human_browser' },
    { t: base + 120_000, path: '/b,"c"', ua: '=HYPERLINK("x")', cat: 'llm_training', actor: 'ai_crawler' },
    { t: base + H + 5_000, path: '/next-hour', ua: 'GPTBot/1.1', cat: 'llm_training', actor: 'ai_crawler' },
  ];
  for (const r of rows) {
    await prisma.event.create({
      data: {
        siteId: site.id, timestamp: new Date(r.t), path: r.path, userAgent: r.ua, trafficCategory: r.cat, actorType: r.actor,
        ip: '203.0.113.0', referer: 'https://secret.example/?token=abc', clientHints: '{"x":1}', evidence: '["ua_match"]',
      },
    });
  }
});
after(async () => {
  process.env.ADMIN_API_KEY = saved;
  await prisma.exportCursor.deleteMany({ where: { siteId: site.id } });
  await prisma.auditLog.deleteMany({ where: { action: 'data.export', target: site.id } });
  await prisma.site.deleteMany({ where: { id: site.id } });
});

test('sigv4: matches the AWS documented GET example', () => {
  // https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html (GET Object)
  const h = signV4({
    method: 'GET',
    url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'),
    headers: { range: 'bytes=0-9' },
    payloadSha256: sha256Hex(''),
    region: 'us-east-1',
    service: 's3',
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    date: new Date('2013-05-24T00:00:00Z'),
  });
  assert.match(h.authorization, /Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/);
  assert.match(h.authorization, /SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,/);
});

test('rows: leave out referer, client hints and scores; keep the masked IP', () => {
  const r = exp.exportRow({ id: 'e1', timestamp: new Date(base), referer: 'https://x/?q=1', clientHints: '{}', scores: '{}', ip: '203.0.113.0', evidence: '["a","b"]' });
  assert.equal(r.ip, '203.0.113.0');
  assert.deepEqual(r.evidence, ['a', 'b']);
  assert.equal(r.timestamp, new Date(base).toISOString());
  for (const k of ['referer', 'clientHints', 'scores']) assert.ok(!(k in r), k);
});

test('csv: quotes separators and neutralises formula cells', () => {
  const r = exp.exportRow({ id: 'e1', timestamp: new Date(base), path: '/b,"c"', userAgent: '=HYPERLINK("x")', evidence: '[]' });
  const line = exp.csvLine(r);
  assert.ok(line.includes('"/b,""c"""'));
  assert.ok(line.includes(`"'=HYPERLINK(""x"")"`));
  assert.equal(exp.CSV_HEADER.split(',').length, exp.EXPORT_FIELDS.length);
});

test('object keys are fixed per site and hour', () => {
  assert.equal(exp.objectKey('tp/', 'site1', new Date(Date.UTC(2026, 0, 10, 8))), 'tp/events/site_id=site1/dt=2026-01-10/hour=08.ndjson.gz');
});

test('settings: off without a bucket, refuse a bad prefix, require https in production', () => {
  assert.equal(exp.s3FromEnv({}), undefined);
  const env = { EXPORT_S3_BUCKET: 'my-bucket', EXPORT_S3_ENDPOINT: 'https://s3.example', EXPORT_S3_ACCESS_KEY_ID: 'a', EXPORT_S3_SECRET_ACCESS_KEY: 'b' };
  const cfg = exp.s3FromEnv(env);
  assert.equal(cfg.prefix, 'trafficpulse/');
  assert.equal(cfg.region, 'us-east-1');
  assert.equal(exp.s3FromEnv({ ...env, EXPORT_S3_PREFIX: '../x' }), undefined);
  assert.equal(exp.s3FromEnv({ ...env, EXPORT_S3_ENDPOINT: 'http://minio:9000', NODE_ENV: 'production' }), undefined);
  assert.ok(exp.s3FromEnv({ ...env, EXPORT_S3_ENDPOINT: 'http://minio:9000', NODE_ENV: 'production', EXPORT_S3_ALLOW_HTTP: 'true' }));
  assert.equal(exp.s3FromEnv({ EXPORT_S3_BUCKET: 'b' }), undefined);
});

test('worker: writes one gzipped file per closed hour, advances the cursor, retries after a failure', async () => {
  const puts = [];
  let fail = true;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (fail) {
        fail = false;
        res.writeHead(503).end('slow down');
        return;
      }
      puts.push({ url: req.url, auth: req.headers.authorization, sha: req.headers['x-amz-content-sha256'], body: Buffer.concat(chunks) });
      res.writeHead(200).end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const cfg = exp.s3FromEnv({
      EXPORT_S3_BUCKET: 'tp-bucket', EXPORT_S3_ENDPOINT: `http://127.0.0.1:${port}`, EXPORT_S3_ACCESS_KEY_ID: 'AK', EXPORT_S3_SECRET_ACCESS_KEY: 'SK',
      EXPORT_START: new Date(base).toISOString(), EXPORT_S3_PREFIX: 'tp/',
    });
    // Only this site: other sites in the shared test database would add files.
    const onlySite = async (fn) => {
      const orig = prisma.site.findMany;
      prisma.site.findMany = async () => [{ id: site.id, createdAt: new Date(0) }];
      try { return await fn(); } finally { prisma.site.findMany = orig; }
    };
    const now = base + 2 * H + cfg.lagMs + 1000; // hours 08 and 09 are closed
    const first = await onlySite(() => exp.runExport(cfg, { now }));
    assert.equal(first.errors, 1);
    assert.equal(first.files, 0);
    assert.equal(await prisma.exportCursor.findUnique({ where: { siteId: site.id } }), null);

    const second = await onlySite(() => exp.runExport(cfg, { now }));
    assert.deepEqual({ files: second.files, rows: second.rows, errors: second.errors }, { files: 2, rows: 3, errors: 0 });
    assert.equal(puts[0].url, `/tp-bucket/tp/events/site_id=${site.id}/dt=${iso.slice(0, 10)}/hour=${iso.slice(11, 13)}.ndjson.gz`);
    assert.match(puts[0].auth, /^AWS4-HMAC-SHA256 Credential=AK\/\d{8}\/us-east-1\/s3\/aws4_request/);
    assert.equal(puts[0].sha, sha256Hex(puts[0].body));
    const lines = gunzipSync(puts[0].body).toString().trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => l.path), ['/a', '/b,"c"']);
    assert.ok(!('referer' in lines[0]));
    const cur = await prisma.exportCursor.findUnique({ where: { siteId: site.id } });
    assert.equal(cur.exportedUntil.getTime(), base + 2 * H);

    const third = await onlySite(() => exp.runExport(cfg, { now }));
    assert.equal(third.files, 0);
  } finally {
    server.close();
  }
});

const get = (qs, headers = {}) => route.GET(new Request(`http://dash.test/api/v1/export/events?${qs}`, { headers: { host: 'dash.test', ...headers } }));

test('download: needs a key, checks the range, streams NDJSON and CSV, writes an audit entry', async () => {
  const range = `from=${new Date(base).toISOString()}&to=${new Date(base + 2 * H).toISOString()}`;
  assert.equal((await get(`siteId=${site.id}&${range}`)).status, 401);
  const auth = { 'x-admin-key': ADMIN };
  assert.equal((await get(`${range}`, auth)).status, 400);
  assert.equal((await get(`siteId=${site.id}&from=2025-01-01T00:00:00Z&to=2025-03-01T00:00:00Z`, auth)).status, 400);
  assert.equal((await get(`siteId=${site.id}&${range}&format=xml`, auth)).status, 400);

  const nd = await get(`siteId=${site.id}&${range}`, auth);
  assert.equal(nd.status, 200);
  assert.match(nd.headers.get('content-type'), /ndjson/);
  const rows = (await nd.text()).trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((r) => r.path), ['/a', '/b,"c"', '/next-hour']);

  const csv = await get(`siteId=${site.id}&${range}&format=csv`, auth);
  const text = await csv.text();
  assert.equal(text.split('\n')[0], exp.CSV_HEADER);
  assert.equal(text.trim().split('\n').length, 4);
  assert.ok(!text.includes('secret.example'));

  const logged = await prisma.auditLog.count({ where: { action: 'data.export', target: site.id } });
  assert.equal(logged, 2);
});
