import { test, before, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createJiti } from 'jiti';

const __dirname = dirname(fileURLToPath(import.meta.url));
if (!process.env.DATABASE_URL) process.env.DATABASE_URL = `file:${resolve(__dirname, '../dev.db')}`;
const jiti = createJiti(import.meta.url, { alias: { '@': resolve(__dirname, '../src') } });
const access = await jiti.import(resolve(__dirname, '../src/lib/access.ts'));
const { verifyJwt, JwksKeySource } = await jiti.import(resolve(__dirname, '../src/lib/jwt.ts'));
const { prisma } = await jiti.import(resolve(__dirname, '../src/lib/prisma.ts'));
const { dbStore } = await jiti.import(resolve(__dirname, '../src/lib/db.ts'));
const tokensRoute = await jiti.import(resolve(__dirname, '../src/app/api/v1/admin/tokens/route.ts'));
const analyticsRoute = await jiti.import(resolve(__dirname, '../src/app/api/v1/analytics/route.ts'));
const reviewRoute = await jiti.import(resolve(__dirname, '../src/app/api/v1/admin/review/route.ts'));
const auditRoute = await jiti.import(resolve(__dirname, '../src/app/api/v1/admin/audit/route.ts'));

const ADMIN = 'test-admin-key-for-access-tests-0123456789';
const saved = { key: process.env.ADMIN_API_KEY, env: process.env.NODE_ENV };
let siteA, siteB;

function sign(claims, key, kid = 'k1', alg = 'RS256') {
  const h = Buffer.from(JSON.stringify({ alg, kid, typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const opts = alg === 'ES256' ? { key, dsaEncoding: 'ieee-p1363' } : key;
  const sig = crypto.sign('sha256', Buffer.from(`${h}.${p}`), opts).toString('base64url');
  return `${h}.${p}.${sig}`;
}
const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwks = () => {
  const ks = new JwksKeySource('https://idp.example/jwks', 600000, 60000, async () => ({ ok: false, status: 500 }));
  ks.load({ keys: [{ ...rsa.publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig' }, { ...ec.publicKey.export({ format: 'jwk' }), kid: 'k2' }] });
  return ks;
};
const now = () => Math.floor(Date.now() / 1000);
const good = (extra = {}) => ({ iss: 'https://idp.example', aud: 'tp-dashboard', exp: now() + 300, email: 'ana@corp.example', groups: ['tp-analysts'], ...extra });

const req = (url, { method = 'GET', headers = {}, body } = {}) =>
  new Request(`http://dash.test${url}`, { method, headers: { host: 'dash.test', ...headers }, body: body ? JSON.stringify(body) : undefined });

before(async () => {
  process.env.ADMIN_API_KEY = ADMIN;
  await prisma.site.deleteMany({ where: { domain: { in: ['access-a.test', 'access-b.test'] } } });
  siteA = await dbStore.getOrCreateSite('access-a.test', 'A', false);
  siteB = await dbStore.getOrCreateSite('access-b.test', 'B', false);
});
after(async () => {
  process.env.ADMIN_API_KEY = saved.key;
  access.setSso(undefined);
  await prisma.apiToken.deleteMany({ where: { name: { startsWith: 'access-test' } } });
  // Only this file's entries: test files run in parallel and others read their own audit rows.
  await prisma.auditLog.deleteMany({ where: { action: { startsWith: 'token.' } } });
  await prisma.site.deleteMany({ where: { id: { in: [siteA.id, siteB.id] } } });
});

test('roles: each role includes the one below', () => {
  assert.ok(access.roleAllows('viewer', 'analytics:read'));
  assert.ok(!access.roleAllows('viewer', 'review:read'));
  assert.ok(access.roleAllows('analyst', 'review:decide'));
  assert.ok(!access.roleAllows('analyst', 'facts:write'));
  assert.ok(!access.roleAllows('analyst', 'tokens:manage'));
  assert.ok(access.roleAllows('admin', 'audit:read'));
});

test('jwt: RS256 and ES256 verify; wrong key, issuer, audience, expiry and alg none fail', async () => {
  const ks = jwks();
  const chk = { issuer: 'https://idp.example', audience: 'tp-dashboard' };
  assert.strictEqual((await verifyJwt(sign(good(), rsa.privateKey), ks, chk)).email, 'ana@corp.example');
  assert.ok(await verifyJwt(sign(good(), ec.privateKey, 'k2', 'ES256'), ks, chk));
  await assert.rejects(verifyJwt(sign(good(), other.privateKey), ks, chk), /signature/);
  await assert.rejects(verifyJwt(sign(good({ iss: 'https://evil' }), rsa.privateKey), ks, chk), /issuer/);
  await assert.rejects(verifyJwt(sign(good({ aud: 'other' }), rsa.privateKey), ks, chk), /audience/);
  await assert.rejects(verifyJwt(sign(good({ exp: now() - 3600 }), rsa.privateKey), ks, chk), /expired/);
  await assert.rejects(verifyJwt(sign(good(), rsa.privateKey, 'nope'), ks, chk), /unknown key/);
  // A header naming RS256 with the EC key's id is refused before any signature check.
  await assert.rejects(verifyJwt(sign(good(), ec.privateKey, 'k2', 'ES256').replace(/^[^.]+/, Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k2' })).toString('base64url')), ks, chk), /does not match/);
  const none = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify(good())).toString('base64url')}.`;
  await assert.rejects(verifyJwt(none, ks, chk), /not allowed/);
  const hs = `${Buffer.from('{"alg":"HS256","kid":"k1"}').toString('base64url')}.${Buffer.from(JSON.stringify(good())).toString('base64url')}.abc`;
  await assert.rejects(verifyJwt(hs, ks, chk), /not allowed/);
});

test('sso: role map, highest rule wins, default role, and no role means no access', () => {
  const rules = access.parseRoleMap('group:tp-analysts=analyst, email:boss@corp.example=admin, domain:corp.example=viewer, bad-entry');
  assert.strictEqual(rules.length, 3);
  const cfg = { rules, defaultRole: undefined };
  assert.strictEqual(access.roleForSso(cfg, 'ana@corp.example', ['tp-analysts']), 'analyst');
  assert.strictEqual(access.roleForSso(cfg, 'Boss@Corp.Example', ['tp-analysts']), 'admin');
  assert.strictEqual(access.roleForSso(cfg, 'x@corp.example', []), 'viewer');
  assert.strictEqual(access.roleForSso(cfg, 'x@else.example', []), undefined);
  assert.strictEqual(access.roleForSso({ rules, defaultRole: 'viewer' }, 'x@else.example', []), 'viewer');
});

test('tokens: created once, scoped to sites, revocable; admin tokens cannot be scoped', async () => {
  const admin = { authorization: `Bearer ${ADMIN}` };
  const bad = await tokensRoute.POST(req('/api/v1/admin/tokens', { method: 'POST', headers: admin, body: { name: 'access-test-x', role: 'admin', siteIds: [siteA.id] } }));
  assert.strictEqual(bad.status, 400);
  const res = await tokensRoute.POST(req('/api/v1/admin/tokens', { method: 'POST', headers: admin, body: { name: 'access-test-viewer', role: 'viewer', siteIds: [siteA.id], expiresInDays: 30 } }));
  assert.strictEqual(res.status, 201);
  const { token, info } = await res.json();
  assert.match(token, /^tp_tok_/);
  const row = await prisma.apiToken.findUnique({ where: { id: info.id } });
  assert.notStrictEqual(row.tokenHash, token, 'only the hash is stored');
  const list = await (await tokensRoute.GET(req('/api/v1/admin/tokens', { headers: admin }))).json();
  assert.ok(!JSON.stringify(list).includes(token) && !JSON.stringify(list).includes(row.tokenHash));

  const as = { authorization: `Bearer ${token}` };
  const own = await analyticsRoute.GET(req(`/api/v1/analytics?type=tiers&siteId=${siteA.id}`, { headers: as }));
  assert.strictEqual(own.status, 200);
  assert.strictEqual((await analyticsRoute.GET(req(`/api/v1/analytics?type=tiers&siteId=${siteB.id}`, { headers: as }))).status, 403);
  assert.strictEqual((await analyticsRoute.GET(req(`/api/v1/analytics?type=tiers&siteId=${siteA.id}`, { headers: { 'x-admin-key': token } }))).status, 200, 'the dashboard key box sends X-Admin-Key');
  const all = await (await analyticsRoute.GET(req('/api/v1/analytics', { headers: as }))).json();
  assert.deepStrictEqual(all.sites.map((s) => s.id), [siteA.id], 'only its own site is listed');
  assert.strictEqual((await reviewRoute.GET(req(`/api/v1/admin/review?siteId=${siteA.id}`, { headers: as }))).status, 403, 'viewer cannot read the review queue');
  assert.strictEqual((await tokensRoute.GET(req('/api/v1/admin/tokens', { headers: as }))).status, 403);
  assert.strictEqual((await analyticsRoute.DELETE(req(`/api/v1/analytics?siteId=${siteA.id}`, { method: 'DELETE', headers: as }))).status, 403);

  await tokensRoute.DELETE(req(`/api/v1/admin/tokens?id=${info.id}`, { method: 'DELETE', headers: admin }));
  assert.strictEqual((await analyticsRoute.GET(req(`/api/v1/analytics?type=tiers&siteId=${siteA.id}`, { headers: as }))).status, 401);
  assert.strictEqual((await analyticsRoute.GET(req('/api/v1/analytics?type=tiers', { headers: { authorization: 'Bearer tp_tok_madeup' } }))).status, 401);

  const log = await (await auditRoute.GET(req('/api/v1/admin/audit?limit=20', { headers: admin }))).json();
  const actions = log.entries.map((e) => e.action);
  assert.ok(actions.includes('token.create') && actions.includes('token.revoke'));
  assert.ok(!JSON.stringify(log).includes(token), 'no secret in the audit log');
});

test('sso: a valid proxy token gets its mapped role; changes need the dashboard origin', async () => {
  access.setSso({
    header: 'cf-access-jwt-assertion',
    issuer: 'https://idp.example',
    audience: 'tp-dashboard',
    keys: jwks(),
    emailClaim: 'email',
    groupsClaim: 'groups',
    rules: access.parseRoleMap('group:tp-analysts=analyst,email:boss@corp.example=admin'),
    defaultRole: undefined,
    allowedOrigins: [],
  });
  try {
    const h = { 'cf-access-jwt-assertion': sign(good(), rsa.privateKey) };
    assert.strictEqual((await reviewRoute.GET(req(`/api/v1/admin/review?siteId=${siteA.id}`, { headers: h }))).status, 200);
    assert.strictEqual((await tokensRoute.GET(req('/api/v1/admin/tokens', { headers: h }))).status, 403);
    const stranger = { 'cf-access-jwt-assertion': sign(good({ email: 'x@else.example', groups: [] }), rsa.privateKey) };
    assert.strictEqual((await analyticsRoute.GET(req('/api/v1/analytics?type=tiers', { headers: stranger }))).status, 401);
    assert.strictEqual((await analyticsRoute.GET(req('/api/v1/analytics?type=tiers'))).status, 401, 'no credentials with SSO on');

    const boss = sign(good({ email: 'boss@corp.example' }), rsa.privateKey);
    const body = { name: 'access-test-sso', role: 'viewer' };
    const cross = await tokensRoute.POST(req('/api/v1/admin/tokens', { method: 'POST', headers: { 'cf-access-jwt-assertion': boss, origin: 'https://evil.example' }, body }));
    assert.strictEqual(cross.status, 403);
    const same = await tokensRoute.POST(req('/api/v1/admin/tokens', { method: 'POST', headers: { 'cf-access-jwt-assertion': boss, origin: 'http://dash.test' }, body }));
    assert.strictEqual(same.status, 201);
    const created = await prisma.auditLog.findFirst({ where: { action: 'token.create', actor: 'sso:boss@corp.example' } });
    assert.ok(created, 'the SSO user is recorded as the actor');
    // The admin key still works with SSO on.
    assert.strictEqual((await tokensRoute.GET(req('/api/v1/admin/tokens', { headers: { 'x-admin-key': ADMIN } }))).status, 200);
  } finally {
    access.setSso(undefined);
  }
});
