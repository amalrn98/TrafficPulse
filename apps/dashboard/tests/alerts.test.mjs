import { test, before, after } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createJiti } from 'jiti';

const __dirname = dirname(fileURLToPath(import.meta.url));
if (!process.env.DATABASE_URL) process.env.DATABASE_URL = `file:${resolve(__dirname, '../dev.db')}`;
const jiti = createJiti(import.meta.url, { alias: { '@': resolve(__dirname, '../src') } });
const alerts = await jiti.import(resolve(__dirname, '../src/lib/alerts.ts'));
const { prisma } = await jiti.import(resolve(__dirname, '../src/lib/prisma.ts'));
const { dbStore } = await jiti.import(resolve(__dirname, '../src/lib/db.ts'));
const route = await jiti.import(resolve(__dirname, '../src/app/api/v1/admin/alerts/route.ts'));
const testRoute = await jiti.import(resolve(__dirname, '../src/app/api/v1/admin/alerts/test/route.ts'));

const ADMIN = 'test-admin-key-for-alert-tests-0123456789';
const saved = { key: process.env.ADMIN_API_KEY, priv: process.env.ALERT_ALLOW_PRIVATE, secret: process.env.ALERT_WEBHOOK_SECRET };
let site, server, port;
const received = [];
let status = 200;
// Recent: the retention test in another file prunes events older than 90 days.
const NOW = Math.floor(Date.now() / 60_000) * 60_000 - 2 * 3600_000;
const MIN = 60_000;

async function addEvents(n, at, data = {}) {
  for (let i = 0; i < n; i++) {
    await prisma.event.create({ data: { siteId: site.id, timestamp: new Date(at - i * 1000), path: '/', userAgent: 'x', trafficCategory: 'human', actorType: 'human_browser', ...data } });
  }
}

before(async () => {
  process.env.ADMIN_API_KEY = ADMIN;
  process.env.ALERT_ALLOW_PRIVATE = 'true';
  process.env.ALERT_WEBHOOK_SECRET = 'whsec-test';
  await prisma.site.deleteMany({ where: { domain: 'alerts-a.test' } });
  site = await dbStore.getOrCreateSite('alerts-a.test', 'Alerts', false);
  server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({ headers: req.headers, body: Buffer.concat(chunks).toString() });
      res.writeHead(status).end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});
after(async () => {
  server.close();
  Object.assign(process.env, { ADMIN_API_KEY: saved.key });
  if (saved.priv === undefined) delete process.env.ALERT_ALLOW_PRIVATE; else process.env.ALERT_ALLOW_PRIVATE = saved.priv;
  if (saved.secret === undefined) delete process.env.ALERT_WEBHOOK_SECRET; else process.env.ALERT_WEBHOOK_SECRET = saved.secret;
  await prisma.alertRule.deleteMany({ where: { name: { startsWith: 'alert-test' } } });
  await prisma.auditLog.deleteMany({ where: { action: { startsWith: 'alert.' } } });
  await prisma.site.deleteMany({ where: { id: site.id } });
});

test('webhook URLs: https only in production, no private or local hosts, no credentials', () => {
  const prod = { NODE_ENV: 'production' };
  assert.equal(alerts.checkWebhookUrl('https://hooks.slack.com/services/T/B/x', prod), undefined);
  assert.match(alerts.checkWebhookUrl('http://hooks.example/x', prod), /https/);
  assert.match(alerts.checkWebhookUrl('https://127.0.0.1/x', prod), /private/);
  assert.match(alerts.checkWebhookUrl('https://10.1.2.3/x', prod), /private/);
  assert.match(alerts.checkWebhookUrl('https://[::1]/x', prod), /private/);
  assert.match(alerts.checkWebhookUrl('https://[::ffff:127.0.0.1]/x', prod), /private/);
  assert.match(alerts.checkWebhookUrl('https://[::127.0.0.1]/x', prod), /private/);
  assert.match(alerts.checkWebhookUrl('https://[64:ff9b::7f00:1]/x', prod), /private/);
  assert.match(alerts.checkWebhookUrl('https://[fec0::1]/x', prod), /private/);
  assert.equal(alerts.checkWebhookUrl('https://[2606:4700::1111]/x', prod), undefined);
  assert.match(alerts.checkWebhookUrl('https://metadata.google.internal/x', prod), /local or internal/);
  assert.match(alerts.checkWebhookUrl('https://user:pw@hooks.example/x', prod), /credentials/);
  assert.equal(alerts.checkWebhookUrl('https://10.1.2.3/x', { ...prod, ALERT_ALLOW_PRIVATE: 'true' }), undefined);
  assert.equal(alerts.maskUrl('https://hooks.slack.com/services/T/B/secret'), 'https://hooks.slack.com/…');
});

test('rule parsing: defaults, unknown filter fields and kind-specific thresholds', () => {
  const ok = alerts.parseRule({ name: 'x', kind: 'count', threshold: 5, url: 'https://hooks.example/x' });
  assert.ok(ok.ok);
  assert.deepEqual({ w: ok.value.windowMin, m: ok.value.minEvents, c: ok.value.cooldownMin, f: ok.value.format, e: ok.value.enabled, s: ok.value.siteId }, { w: 60, m: 20, c: 60, f: 'json', e: true, s: null });
  assert.match(alerts.parseRule({ name: 'x', kind: 'count', threshold: 5, url: 'https://h.example/x', filter: { ip: '1.2.3.4' } }).error, /not supported/);
  assert.match(alerts.parseRule({ name: 'x', kind: 'bogus', threshold: 5, url: 'https://h.example/x' }).error, /kind/);
  assert.match(alerts.parseRule({ name: 'x', kind: 'count', threshold: 5, url: 'https://h.example/x', windowMin: 1 }).error, /windowMin/);
  assert.ok(alerts.checkThreshold('share', 1.5));
  assert.ok(alerts.checkThreshold('spike', 1));
  assert.equal(alerts.checkThreshold('spike', 3), undefined);
});

test('evaluation: count, share and spike', async () => {
  await addEvents(30, NOW - MIN, { actorType: 'human_browser' });
  await addEvents(10, NOW - 2 * MIN, { actorType: 'ai_agent', trafficCategory: 'ai_agent' });
  // Baseline for the spike: 24 earlier 10-minute windows with 1 ai_agent event each.
  for (let w = 1; w <= 24; w++) await addEvents(1, NOW - w * 10 * MIN - 5 * MIN, { actorType: 'ai_agent', trafficCategory: 'ai_agent' });

  const base = { siteId: site.id, windowMin: 10, minEvents: 5 };
  const c = await alerts.evaluateRule({ ...base, kind: 'count', filter: { actorType: 'ai_agent' }, threshold: 10 }, NOW);
  assert.deepEqual({ f: c.firing, n: c.count }, { f: true, n: 10 });
  const s = await alerts.evaluateRule({ ...base, kind: 'share', filter: { actorType: 'ai_agent' }, threshold: 0.3 }, NOW);
  assert.equal(s.total, 40);
  assert.equal(s.value, 0.25);
  assert.equal(s.firing, false);
  const sp = await alerts.evaluateRule({ ...base, kind: 'spike', filter: { actorType: 'ai_agent' }, threshold: 5 }, NOW);
  assert.equal(sp.baseline, 1);
  assert.equal(sp.firing, true);
  const quiet = await alerts.evaluateRule({ ...base, kind: 'spike', filter: { actorType: 'ai_agent' }, threshold: 20 }, NOW);
  assert.equal(quiet.firing, false);
});

test('worker: notifies once when firing, honours the cooldown, resolves, retries a failed delivery', async () => {
  const rule = await prisma.alertRule.create({
    data: { name: 'alert-test-worker', siteId: site.id, kind: 'count', filter: JSON.stringify({ actorType: 'ai_agent' }), windowMin: 10, threshold: 10, minEvents: 1, cooldownMin: 60, url: `http://127.0.0.1:${port}/hook`, format: 'json', createdBy: 'test' },
  });
  const only = async (fn) => {
    const orig = prisma.alertRule.findMany;
    prisma.alertRule.findMany = async () => [await prisma.alertRule.findUnique({ where: { id: rule.id } })];
    try { return await fn(); } finally { prisma.alertRule.findMany = orig; }
  };
  received.length = 0;
  status = 500;
  let r = await only(() => alerts.runAlerts({ now: NOW }));
  assert.deepEqual(r, { checked: 1, fired: 0, resolved: 0, errors: 1 });
  let row = await prisma.alertRule.findUnique({ where: { id: rule.id } });
  assert.equal(row.state, 'ok');
  assert.match(row.lastError, /500/);

  status = 200;
  r = await only(() => alerts.runAlerts({ now: NOW }));
  assert.equal(r.fired, 1);
  const msg = JSON.parse(received.at(-1).body);
  assert.equal(msg.status, 'firing');
  assert.equal(msg.count, 10);
  assert.equal(msg.site.domain, 'alerts-a.test');
  for (const k of ['ip', 'userAgent', 'path']) assert.ok(!JSON.stringify(msg).includes(`"${k}"`), k);
  const sig = received.at(-1).headers['x-trafficpulse-signature'];
  const [t, v1] = sig.split(',').map((p) => p.split('=')[1]);
  assert.equal(v1, crypto.createHmac('sha256', 'whsec-test').update(`${t}.${received.at(-1).body}`).digest('hex'));

  const sent = received.length;
  r = await only(() => alerts.runAlerts({ now: NOW + MIN }));
  assert.equal(received.length, sent, 'no repeat while still firing');

  // 20 minutes later the window is empty: resolved.
  r = await only(() => alerts.runAlerts({ now: NOW + 20 * MIN }));
  assert.equal(r.resolved, 1);
  assert.equal(JSON.parse(received.at(-1).body).status, 'resolved');

  // Firing again within the cooldown waits.
  r = await only(() => alerts.runAlerts({ now: NOW + 2 * MIN }));
  assert.equal(r.fired, 0);
  row = await prisma.alertRule.findUnique({ where: { id: rule.id } });
  assert.equal(row.state, 'ok');
});

test('slack format: one text field with counts', () => {
  const text = alerts.slackText({ type: 'trafficpulse.alert', status: 'firing', rule: { id: 'r', name: 'Agents', kind: 'share', windowMin: 60, threshold: 0.2, filter: { actorType: 'ai_agent' } }, site: { id: 's', domain: 'a.test' }, value: 0.25, count: 50, total: 200, at: '' });
  assert.match(text, /Alert firing: Agents\* \(a\.test\)/);
  assert.match(text, /50 events \(actorType=ai_agent\) in the last 60 min, 25% of 200/);
});

const call = (fn, url, { method = 'GET', body, key = ADMIN } = {}) =>
  fn(new Request(`http://dash.test${url}`, { method, headers: { host: 'dash.test', ...(key ? { 'x-admin-key': key } : {}), 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }));

test('API: admin only, hides the webhook path, validates, audits, sends a test', async () => {
  assert.equal((await call(route.GET, '/api/v1/admin/alerts', { key: null })).status, 401);
  const bad = await call(route.POST, '/api/v1/admin/alerts', { method: 'POST', body: { name: 'alert-test-api', kind: 'share', threshold: 3, url: 'https://h.example/x' } });
  assert.equal(bad.status, 400);
  const created = await call(route.POST, '/api/v1/admin/alerts', { method: 'POST', body: { name: 'alert-test-api', kind: 'count', threshold: 1, siteId: site.id, url: `http://127.0.0.1:${port}/secret-path`, filter: { actorType: 'ai_agent' } } });
  assert.equal(created.status, 201);
  const { rule } = await created.json();
  assert.equal(rule.destination, `http://127.0.0.1:${port}/…`);
  assert.ok(!JSON.stringify(rule).includes('secret-path'));

  const list = await (await call(route.GET, '/api/v1/admin/alerts')).json();
  assert.ok(!JSON.stringify(list).includes('secret-path'));

  const patched = await call(route.PATCH, `/api/v1/admin/alerts?id=${rule.id}`, { method: 'PATCH', body: { kind: 'spike' } });
  assert.equal(patched.status, 400, 'threshold 1 is not valid for a spike');
  const ok = await call(route.PATCH, `/api/v1/admin/alerts?id=${rule.id}`, { method: 'PATCH', body: { enabled: false } });
  assert.equal((await ok.json()).rule.enabled, false);

  received.length = 0;
  const t = await call(testRoute.POST, `/api/v1/admin/alerts/test?id=${rule.id}`, { method: 'POST' });
  assert.equal(t.status, 200);
  assert.equal(JSON.parse(received[0].body).status, 'test');

  const audit = await prisma.auditLog.findMany({ where: { action: { startsWith: 'alert.' }, target: rule.id } });
  assert.deepEqual(audit.map((a) => a.action).sort(), ['alert.create', 'alert.test', 'alert.update']);
  assert.ok(audit.every((a) => !String(a.detail).includes('secret-path')));

  assert.equal((await call(route.DELETE, `/api/v1/admin/alerts?id=${rule.id}`, { method: 'DELETE' })).status, 200);
});
