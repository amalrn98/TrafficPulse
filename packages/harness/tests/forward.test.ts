import { test } from 'node:test';
import assert from 'node:assert';
import { forwardVisit } from '../src/serve';

test('forwardVisit: sends the middleware payload as is and the sensor payload with the visitor IP and beacon headers', async () => {
  const calls: Array<{ url: string; auth: string; body: any }> = [];
  const fetchImpl = (async (url: string, init: any) => {
    calls.push({ url, auth: init.headers.Authorization, body: JSON.parse(init.body) });
    return { ok: calls.length === 1 } as Response;
  }) as unknown as typeof fetch;
  const visit: any = {
    runId: 'r1', cellId: 'c1', visitId: 'v1', firstSeen: 0,
    middleware: { payload: { siteId: 'harness', path: '/h/r1/c1/v1', userAgent: 'UA', clientIp: '198.51.100.7', visitorHeaders: { accept: 'text/html' }, idempotencyKey: 'k1' }, transportHeaders: {} },
    browser_sensor: { payload: { siteId: 'harness', path: '/h/r1/c1/v1', userAgent: 'UA', clientSignals: { webdriver: false } }, transportHeaders: { 'sec-ch-ua': '"Chromium"' } },
  };
  const r = await forwardVisit({ url: 'https://dash.example/', siteId: 'site9', apiKey: 'tp_live_x' }, visit, fetchImpl);
  assert.deepEqual(r, { sent: 1, failed: 1 });
  assert.equal(calls[0].url, 'https://dash.example/api/v1/events');
  assert.equal(calls[0].auth, 'Bearer tp_live_x');
  assert.equal(calls[0].body.siteId, 'site9');
  assert.equal(calls[0].body.clientIp, '198.51.100.7');
  assert.equal(calls[0].body.idempotencyKey, 'k1');
  assert.equal(calls[1].body.siteId, 'site9');
  assert.equal(calls[1].body.clientIp, '198.51.100.7');
  assert.deepEqual(calls[1].body.visitorHeaders, { 'sec-ch-ua': '"Chromium"' });
  assert.equal(calls[1].body.idempotencyKey, 'v1_sensor');
  assert.ok(calls[1].body.clientSignals);
});
