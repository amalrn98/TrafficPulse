import { test } from 'node:test';
import assert from 'node:assert';
import { createJiti } from 'jiti';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const jiti = createJiti(import.meta.url);
const { maskIpAddress, extractClientIp } = await jiti.import(resolve(root, 'src/lib/ip-utils.ts'));
const { MemoryRateLimiter } = await jiti.import(resolve(root, 'src/lib/rate-limit.ts'));
const { metricsRegistry } = await jiti.import(resolve(root, 'src/lib/metrics.ts'));
const { verifyAdminAuth } = await jiti.import(resolve(root, 'src/lib/auth.ts'));
const { validateIngestPayload } = await jiti.import(resolve(root, 'src/lib/validation.ts'));

test('maskIpAddress truncates compressed IPv6 to /64', () => {
  assert.strictEqual(maskIpAddress('2001:db8:1:2:3:4:5:6'), '2001:db8:1:2::');
  assert.strictEqual(maskIpAddress('2001:db8::1'), '2001:db8:0:0::');
  assert.strictEqual(maskIpAddress('::ffff:66.249.66.1'), '66.249.66.0');
  assert.strictEqual(maskIpAddress('1.2.3.4'), '1.2.3.0');
  assert.strictEqual(maskIpAddress('not-an-ip'), 'masked');
});

test('extractClientIp ignores forwarding headers unless TRUST_PROXY=true', () => {
  const prev = process.env.TRUST_PROXY;
  try {
    const h = new Headers({ 'x-forwarded-for': '1.2.3.4' });
    delete process.env.TRUST_PROXY;
    assert.strictEqual(extractClientIp(h), '');
  } finally {
    if (prev === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = prev;
  }
});

test('extractClientIp does not take the client-controlled leftmost XFF entry', () => {
  const prevTrust = process.env.TRUST_PROXY;
  const prevHops = process.env.TRUSTED_PROXY_HOPS;
  try {
    process.env.TRUST_PROXY = 'true';
    delete process.env.TRUSTED_PROXY_HOPS;
    const ip = extractClientIp(new Headers({ 'x-forwarded-for': '66.249.66.1, 203.0.113.9' }));
    assert.strictEqual(ip, '203.0.113.9');
  } finally {
    if (prevTrust === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = prevTrust;
    if (prevHops === undefined) delete process.env.TRUSTED_PROXY_HOPS;
    else process.env.TRUSTED_PROXY_HOPS = prevHops;
  }
});

test('MemoryRateLimiter cleanup removes idle drained buckets and is bounded', () => {
  const rl = new MemoryRateLimiter({ maxTokens: 5, refillRatePerSec: 1 });
  for (let i = 0; i < 5; i++) rl.check('k');
  const real = Date.now;
  try {
    Date.now = () => real() + 11 * 60 * 1000;
    rl.cleanup();
  } finally {
    Date.now = real;
  }
  assert.strictEqual(rl.buckets.has('k'), false);
  const big = new MemoryRateLimiter();
  for (let i = 0; i < 120000; i++) big.check('x' + i);
  assert.ok(big.buckets.size <= 100000);
});

test('histogram buckets are cumulative exactly once', () => {
  metricsRegistry.recordDbLatencyMs(3);
  const lines = metricsRegistry.renderPrometheus().split('\n').filter((l) => l.startsWith('trafficpulse_db_duration_seconds_bucket'));
  const counts = lines.map((l) => Number(l.split(' ').pop()));
  assert.ok(Math.max(...counts) === counts[counts.length - 1], '+Inf must be the maximum bucket');
});

test('malformed cookie header cannot crash admin auth, and cookies are not accepted', () => {
  const prevKey = process.env.ADMIN_API_KEY;
  const prevEnv = process.env.NODE_ENV;
  try {
    process.env.ADMIN_API_KEY = 'secret';
    process.env.NODE_ENV = 'production';
    const ok = verifyAdminAuth(new Request('http://x/', { headers: { authorization: 'Bearer secret', cookie: 'tp_admin_key=%E0%A4%A' } }));
    assert.strictEqual(ok.authorized, true);
    const viaCookie = verifyAdminAuth(new Request('http://x/', { headers: { cookie: 'tp_admin_key=secret' } }));
    assert.strictEqual(viaCookie.authorized, false);
  } finally {
    if (prevKey === undefined) delete process.env.ADMIN_API_KEY;
    else process.env.ADMIN_API_KEY = prevKey;
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
  }
});

test('validation strips query strings and fragments from path and referer', () => {
  const r = validateIngestPayload({ siteId: 's1', path: '/a/b?token=abc#x', referer: 'https://e.com/p?email=a@b.c' });
  assert.strictEqual(r.data.path, '/a/b');
  assert.strictEqual(r.data.referer, 'https://e.com/p');
});

test('validation keeps only allowlisted visitor headers and a clean utm_source', () => {
  const r = validateIngestPayload({
    siteId: 's1',
    utmSource: 'ChatGPT.com',
    visitorHeaders: {
      'sec-fetch-mode': 'navigate',
      'sec-ch-ua-platform': '"macOS"',
      cookie: 'session=1',
      authorization: 'Bearer x',
      accept: 7,
    },
  });
  assert.strictEqual(r.data.utmSource, 'chatgpt.com');
  assert.deepStrictEqual(r.data.visitorHeaders, { 'sec-ch-ua-platform': '"macOS"', 'sec-fetch-mode': 'navigate' });

  const bad = validateIngestPayload({ siteId: 's1', utmSource: '<script>' });
  assert.strictEqual(bad.data.utmSource, undefined);
});

test('traffic mix buckets split humans by AI referral and keep unknown separate', async () => {
  const { trafficMixBucket } = await jiti.import(resolve(root, 'src/lib/db.ts'));
  assert.strictEqual(trafficMixBucket('human_browser', 'ai_answer'), 'human_from_ai');
  assert.strictEqual(trafficMixBucket('human_browser', 'search'), 'human_other');
  assert.strictEqual(trafficMixBucket('human_browser', null), 'human_other');
  assert.strictEqual(trafficMixBucket('ai_agent', 'ai_answer'), 'ai_agent');
  assert.strictEqual(trafficMixBucket('unknown', null), 'unknown');
  assert.strictEqual(trafficMixBucket('something_new', null), 'unknown');
});

test('humans from AI answers are broken down by platform and by app', async () => {
  const { summarizeAiReferralBreakdown } = await jiti.import(resolve(root, 'src/lib/db.ts'));
  const b = summarizeAiReferralBreakdown([
    { clientOs: 'android', inAppBrowser: true, inAppName: 'ChatGPT', count: 4 },
    { clientOs: 'ios', inAppBrowser: true, inAppName: null, count: 3 },
    { clientOs: 'windows', inAppBrowser: false, inAppName: null, count: 5 },
    { clientOs: 'android', inAppBrowser: false, inAppName: null, count: 1 },
    { clientOs: null, inAppBrowser: false, inAppName: null, count: 2 },
  ]);
  assert.deepStrictEqual(b.byPlatform, [
    { platform: 'android', count: 5 },
    { platform: 'windows', count: 5 },
    { platform: 'ios', count: 3 },
    { platform: 'unknown', count: 2 },
  ]);
  assert.deepStrictEqual(b.byApp, [
    { app: 'Browser', inApp: false, count: 8 },
    { app: 'ChatGPT', inApp: true, count: 4 },
    { app: 'Unknown app', inApp: true, count: 3 },
  ]);
});

test('declared AI agents are grouped by mode in the documented order', async () => {
  const { summarizeAiAgentModes } = await jiti.import(resolve(root, 'src/lib/db.ts'));
  const rows = summarizeAiAgentModes([
    { agentMode: 'user_fetch', vendorId: 'openai', count: 2 },
    { agentMode: 'search_index', vendorId: 'perplexity', count: 1 },
    { agentMode: 'search_index', vendorId: 'openai', count: 5 },
    { agentMode: 'training_crawl', vendorId: 'anthropic', count: 3 },
    { agentMode: null, vendorId: null, count: 9 },
  ]);
  assert.deepStrictEqual(rows.map((r) => [r.mode, r.count]), [['training_crawl', 3], ['search_index', 6], ['user_fetch', 2]]);
  assert.deepStrictEqual(rows[1].vendors.map((v) => v.vendorId), ['openai', 'perplexity']);
});

test('signed agent requests are summed by outcome and by Signature-Agent', async () => {
  const { summarizeSignedRequests } = await jiti.import(resolve(root, 'src/lib/db.ts'));
  const s = summarizeSignedRequests([
    { signatureAgent: 'https://chatgpt.com', signatureStatus: 'verified', count: 7 },
    { signatureAgent: 'https://chatgpt.com', signatureStatus: 'invalid', count: 1 },
    { signatureAgent: 'https://chatgpt.com', signatureStatus: 'expired', count: 1 },
    { signatureAgent: 'https://agent.example.org', signatureStatus: 'unlisted_agent', count: 2 },
    { signatureAgent: null, signatureStatus: 'malformed', count: 1 },
    { signatureAgent: null, signatureStatus: null, count: 50 },
  ]);
  assert.deepStrictEqual([s.total, s.verified, s.failed, s.unlisted, s.other], [12, 7, 2, 2, 1]);
  assert.deepStrictEqual(s.byAgent[0], { agent: 'https://chatgpt.com', verified: 7, failed: 2, unlisted: 0, other: 0 });
});

test('review queue: only unsure non-browser User-Agents, datacenter unknowns and unsure sessions are candidates', async () => {
  const { reviewCandidates, suggestUaToken, nextStatus, REVIEW_MIN_COUNT, REVIEW_QUEUE_CAP } = await jiti.import(resolve(root, 'src/lib/review.ts'));
  const bot = { actorType: 'unknown', confidence: 0.4, evidence: JSON.stringify(['non_browser_unrecognized_signature']), userAgent: 'FooBot/1.0', asn: 64500, networkType: 'datacenter', verifiedOrigin: false };
  assert.deepStrictEqual(reviewCandidates(bot).map((c) => c.kind), ['user_agent', 'asn']);
  // A browser User-Agent is never queued as an identifier
  const browser = { ...bot, evidence: JSON.stringify(['standard_browser_ua_tokens']), userAgent: 'Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36' };
  assert.deepStrictEqual(reviewCandidates(browser).map((c) => c.kind), ['asn']);
  // Confident or verified results are not queued
  assert.deepStrictEqual(reviewCandidates({ ...bot, actorType: 'automation_tool', confidence: 0.8 }), []);
  assert.deepStrictEqual(reviewCandidates({ ...bot, verifiedOrigin: true }), []);
  // Sessions need several requests and an unsure label
  const session = { sessionId: 's1', actorType: 'unknown', confidence: 0.3, eventCount: 3 };
  assert.ok(reviewCandidates({ ...browser, networkType: 'residential_or_mobile' }, session).some((c) => c.kind === 'session'));
  assert.deepStrictEqual(reviewCandidates({ ...browser, networkType: 'residential_or_mobile' }, { ...session, eventCount: 2 }), []);

  assert.strictEqual(suggestUaToken('Bytespider/1.0 (+https://x)'), 'Bytespider');
  assert.strictEqual(suggestUaToken('Mozilla/5.0 (compatible; FooCrawler/2.0; +https://foo)'), 'FooCrawler');
  assert.strictEqual(suggestUaToken('Mozilla/5.0 (X11) Gecko/20100101 Firefox/120.0'), undefined);

  assert.strictEqual(nextStatus('collecting', REVIEW_MIN_COUNT - 1, 'user_agent', 0), 'collecting');
  assert.strictEqual(nextStatus('collecting', REVIEW_MIN_COUNT, 'user_agent', 0), 'pending');
  assert.strictEqual(nextStatus('collecting', REVIEW_MIN_COUNT, 'user_agent', REVIEW_QUEUE_CAP), 'collecting', 'queue full');
  assert.strictEqual(nextStatus('rejected', 99, 'user_agent', 0), 'rejected');
  assert.strictEqual(nextStatus('collecting', 1, 'session', 0), 'pending');
});

test('sessions: key uses stored values only, and labels are revised with history', async () => {
  const { sessionKey, reviseSession, MAX_REVISIONS } = await jiti.import(resolve(root, 'src/lib/sessions.ts'));
  const k = sessionKey('site1', '198.51.100.0', 'Mozilla/5.0');
  assert.match(k, /^[0-9a-f]{64}$/);
  assert.notStrictEqual(k, sessionKey('site2', '198.51.100.0', 'Mozilla/5.0'));

  const at = new Date('2026-12-01T12:00:00Z');
  // A new session is labelled, not revised
  assert.strictEqual(reviseSession({ actorType: 'unknown', eventCount: 0, revisions: [] }, { actorType: 'human_browser', evidence: [] }, at).revised, false);
  // Same label: no revision
  assert.strictEqual(reviseSession({ actorType: 'human_browser', eventCount: 3, revisions: [] }, { actorType: 'human_browser', evidence: [] }, at).revised, false);
  const r = reviseSession({ actorType: 'human_browser', eventCount: 3, revisions: [] }, { actorType: 'ai_agent', evidence: ['session:js_without_interaction'] }, at);
  assert.strictEqual(r.revised, true);
  assert.deepStrictEqual(r.revisions[0], { at: at.toISOString(), from: 'human_browser', to: 'ai_agent', evidence: ['session:js_without_interaction'] });
  const many = Array.from({ length: MAX_REVISIONS }, (_, i) => ({ at: at.toISOString(), from: 'a', to: String(i), evidence: [] }));
  assert.strictEqual(reviseSession({ actorType: 'x', eventCount: 1, revisions: many }, { actorType: 'y', evidence: [] }, at).revisions.length, MAX_REVISIONS);
});
