import { test, before, after } from 'node:test';
import assert from 'node:assert';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createJiti } from 'jiti';

const __dirname = dirname(fileURLToPath(import.meta.url));
if (!process.env.DATABASE_URL) {
  process.env.DATABASE_URL = `file:${resolve(__dirname, '../dev.db')}`;
}
const jiti = createJiti(import.meta.url);
const { dbStore } = await jiti.import(resolve(__dirname, '../src/lib/db.ts'));
const { prisma } = await jiti.import(resolve(__dirname, '../src/lib/prisma.ts'));

let siteA;
let siteB;

before(async () => {
  // Remove any leftover test sites first so creation returns the one-time raw API key
  await prisma.site.deleteMany({
    where: { domain: { in: ['tenant-a.com', 'tenant-b.com'] } },
  });

  // Setup clean test sites
  siteA = await dbStore.getOrCreateSite('tenant-a.com', 'Tenant A Production', false);
  siteB = await dbStore.getOrCreateSite('tenant-b.com', 'Tenant B Production', false);

  // Clean events for these test sites
  await prisma.event.deleteMany({
    where: { siteId: { in: [siteA.id, siteB.id] } },
  });
});

after(async () => {
  // Clean up
  await prisma.event.deleteMany({
    where: { siteId: { in: [siteA.id, siteB.id] } },
  });
  await prisma.site.deleteMany({
    where: { id: { in: [siteA.id, siteB.id] } },
  });
  await prisma.$disconnect();
});

test('Database Persistence - Registers sites with hashed API keys without persisting plaintext keys', async () => {
  assert.ok(siteA.id);
  assert.strictEqual(siteA.domain, 'tenant-a.com');
  assert.ok(siteA.apiKey.startsWith('tp_live_'));
  assert.strictEqual(siteA.isDemo, false);

  // Verify raw API key is NOT stored in plaintext in the database (SEC-02)
  const rawDbSite = await prisma.site.findUnique({ where: { id: siteA.id } });
  assert.strictEqual(rawDbSite?.apiKey, null, 'Plaintext API key must never be persisted on disk');
  assert.ok(rawDbSite?.keyHash, 'SHA-256 keyHash must be persisted');

  // Subsequent fetches by ID must not expose the raw API key
  const fetched = await dbStore.getSiteById(siteA.id);
  assert.strictEqual(fetched?.domain, 'tenant-a.com');
  assert.strictEqual(fetched?.apiKey, undefined);

  const byApiKey = await dbStore.getSiteByApiKey(siteA.apiKey);
  assert.strictEqual(byApiKey?.id, siteA.id);
});

test('Database Persistence - Records events persistently with epistemic fields', async () => {
  const result = await dbStore.recordEvent({
    siteId: siteA.id,
    idempotencyKey: 'idem_evt_001',
    timestamp: new Date().toISOString(),
    path: '/api/v1/resource',
    method: 'GET',
    actorType: 'ai_crawler',
    actorName: 'GPTBot',
    activityType: 'content_fetch',
    verificationStatus: 'verified',
    confidence: 0.95,
    evidence: JSON.stringify(['matched_rule:GPTBot', 'verified_cidr:20.15.240.0/20']),
    trafficCategory: 'llm_training',
    botIdentifier: 'GPTBot',
    actorFamily: 'OpenAI',
    intent: 'pre_training',
    verifiedOrigin: true,
    userAgent: 'GPTBot/1.2',
    ip: '20.15.240.10',
    statusCode: 200,
    durationMs: 32,
    isDemo: false,
  });

  assert.strictEqual(result.isDuplicate, false);
  assert.ok(result.event.id);
  assert.strictEqual(result.event.actorType, 'ai_crawler');
  assert.strictEqual(result.event.verificationStatus, 'verified');

  // Verify it exists in persistent database
  const fromDb = await prisma.event.findUnique({
    where: { id: result.event.id },
  });
  assert.ok(fromDb);
  assert.strictEqual(fromDb.siteId, siteA.id);
  assert.strictEqual(fromDb.trafficCategory, 'llm_training');
  assert.strictEqual(fromDb.verifiedOrigin, true);
});

test('Database Persistence - Idempotency detects duplicate submissions without inflating metrics', async () => {
  const duplicateSubmission = await dbStore.recordEvent({
    siteId: siteA.id,
    idempotencyKey: 'idem_evt_001', // Exact same idempotency key for siteA
    timestamp: new Date().toISOString(),
    path: '/api/v1/resource',
    method: 'GET',
    actorType: 'ai_crawler',
    actorName: 'GPTBot',
    activityType: 'content_fetch',
    verificationStatus: 'verified',
    confidence: 0.95,
    trafficCategory: 'llm_training',
    botIdentifier: 'GPTBot',
    actorFamily: 'OpenAI',
    intent: 'pre_training',
    verifiedOrigin: true,
    userAgent: 'GPTBot/1.2',
    statusCode: 200,
    isDemo: false,
  });

  assert.strictEqual(duplicateSubmission.isDuplicate, true);

  // Total count in DB must still be 1
  const count = await prisma.event.count({
    where: { siteId: siteA.id, idempotencyKey: 'idem_evt_001' },
  });
  assert.strictEqual(count, 1, 'Duplicate request must not create second row in database');
});

test('Tenant Isolation - Cross-tenant queries are strictly separated', async () => {
  // Record event for Tenant B
  await dbStore.recordEvent({
    siteId: siteB.id,
    idempotencyKey: 'idem_b_001',
    timestamp: new Date().toISOString(),
    path: '/tenant-b-only',
    method: 'POST',
    actorType: 'human_browser',
    actorName: 'Chrome',
    activityType: 'page_view',
    verificationStatus: 'claimed',
    confidence: 0.65,
    trafficCategory: 'human',
    actorFamily: 'VerifiedHuman',
    intent: 'user_browse',
    verifiedOrigin: false,
    userAgent: 'Mozilla/5.0 Chrome/128.0',
    statusCode: 200,
    isDemo: false,
  });

  // Query overview for Tenant A
  const overviewA = await dbStore.getOverview(siteA.id, false);
  // Query overview for Tenant B
  const overviewB = await dbStore.getOverview(siteB.id, false);

  assert.strictEqual(overviewA.categories.llm_training, 1);
  assert.strictEqual(overviewA.categories.human, 0); // Must NOT see Tenant B's human event

  assert.strictEqual(overviewB.categories.human, 1);
  assert.strictEqual(overviewB.categories.llm_training, 0); // Must NOT see Tenant A's bot event
});

test('Demo Data Isolation - Production queries never mix simulated demo data', async () => {
  // Record a demo event for site A
  await dbStore.recordEvent({
    siteId: siteA.id,
    idempotencyKey: 'idem_demo_test_01',
    timestamp: new Date().toISOString(),
    path: '/demo-path',
    method: 'GET',
    actorType: 'ai_agent',
    actorName: 'PerplexityBot',
    activityType: 'api_query',
    verificationStatus: 'verified',
    confidence: 0.95,
    trafficCategory: 'ai_agent',
    actorFamily: 'Perplexity',
    intent: 'rag_inference',
    verifiedOrigin: true,
    userAgent: 'PerplexityBot/1.0',
    statusCode: 200,
    isDemo: true, // Marked as DEMO!
  });

  // Production query (isDemo: false)
  const prodOverview = await dbStore.getOverview(siteA.id, false);
  assert.strictEqual(prodOverview.categories.ai_agent, 0, 'Production query must exclude demo events');

  // Demo query (isDemo: true)
  const demoOverview = await dbStore.getOverview(siteA.id, true);
  assert.strictEqual(demoOverview.categories.ai_agent, 1, 'Demo query must find demo event');
});

test('Time Bucketing - Unambiguous UTC timeseries buckets prevent cross-day hour folding', async () => {
  const timeseries = await dbStore.getTimeseries(siteA.id, false);
  assert.ok(Array.isArray(timeseries));
  assert.strictEqual(timeseries.length, 12);

  // Each bucket must contain full UTC timestamp
  for (const bucket of timeseries) {
    assert.ok(bucket.isoTimestamp, 'Must have ISO timestamp');
    assert.ok(bucket.isoTimestamp.endsWith('Z'), 'Timestamp must be UTC');
    assert.ok(bucket.time.includes('UTC'), 'Label must explicitly declare UTC');
  }
});

test('Data Lifecycle - Supports retention pruning and per-site deletion', async () => {
  // Prune retention events
  const pruned = await dbStore.pruneRetentionEvents(90);
  assert.ok(typeof pruned.count === 'number');

  // Delete all events for site B
  const deleted = await dbStore.deleteSiteEvents(siteB.id);
  assert.ok(typeof deleted.count === 'number');

  const overviewB = await dbStore.getOverview(siteB.id, false);
  assert.strictEqual(overviewB.total, 0, 'Site B should have 0 events after deletion');
});

test('Database Persistence - Client environment is stored and broken down for humans from AI answers', async () => {
  const base = {
    siteId: siteA.id,
    timestamp: new Date().toISOString(),
    path: '/article',
    method: 'GET',
    actorType: 'human_browser',
    activityType: 'page_view',
    verificationStatus: 'inferred',
    confidence: 0.8,
    evidence: '[]',
    trafficCategory: 'human',
    referralType: 'ai_answer',
    referralSource: 'chatgpt',
    userAgent: 'Mozilla/5.0',
    statusCode: 200,
    isDemo: false,
  };
  const inApp = await dbStore.recordEvent({ ...base, idempotencyKey: 'idem_env_1', clientOs: 'android', clientBrowser: 'android_webview', clientMobile: true, inAppBrowser: true, inAppName: 'ChatGPT' });
  assert.strictEqual(inApp.event.inAppName, 'ChatGPT');
  assert.strictEqual(inApp.event.clientMobile, true);
  await dbStore.recordEvent({ ...base, idempotencyKey: 'idem_env_2', clientOs: 'windows', clientBrowser: 'chrome', clientMobile: false });
  const overview = await dbStore.getOverview(siteA.id, false);
  assert.ok(overview.aiReferralsByPlatform.some((r) => r.platform === 'android' && r.count >= 1));
  assert.ok(overview.aiReferralsByApp.some((r) => r.app === 'ChatGPT' && r.inApp));
  assert.ok(overview.aiReferralsByApp.some((r) => r.app === 'Browser' && !r.inApp));
});

test('Database Persistence - Vendor and mode of declared agents are stored and grouped', async () => {
  const stored = await dbStore.recordEvent({
    siteId: siteA.id,
    idempotencyKey: 'idem_mode_1',
    timestamp: new Date().toISOString(),
    path: '/docs',
    method: 'GET',
    actorType: 'ai_agent',
    actorName: 'OAI-SearchBot',
    activityType: 'content_fetch',
    verificationStatus: 'claimed',
    confidence: 0.7,
    evidence: '[]',
    trafficCategory: 'ai_agent',
    userAgent: 'OAI-SearchBot/1.0',
    statusCode: 200,
    isDemo: false,
    vendorId: 'openai',
    agentMode: 'search_index',
  });
  assert.strictEqual(stored.event.agentMode, 'search_index');
  const overview = await dbStore.getOverview(siteA.id, false);
  const row = overview.aiAgentModes.find((m) => m.mode === 'search_index');
  assert.ok(row && row.vendors.some((v) => v.vendorId === 'openai'));
});

test('Sessions - Requests from one visitor share a session whose label is revised over time', async () => {
  const { attachToSession } = await jiti.import(resolve(__dirname, '../src/lib/sessions.ts'));
  const t0 = Date.now() - 10 * 60 * 1000;
  const humanScores = { human_browser: 0.72, ai_agent: 0.12, automation_tool: 0.08, ai_crawler: 0.04, search_crawler: 0.04 };
  const results = [];
  for (let i = 0; i < 6; i++) {
    const { event } = await dbStore.recordEvent({
      siteId: siteB.id,
      idempotencyKey: `idem_sess_${i}`,
      timestamp: new Date(t0 + i * 4000).toISOString(),
      path: `/page/${i}`,
      method: 'GET',
      actorType: 'human_browser',
      activityType: 'page_view',
      verificationStatus: 'inferred',
      confidence: 0.72,
      evidence: '[]',
      trafficCategory: 'human',
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36',
      ip: '198.51.100.0',
      statusCode: 200,
      isDemo: false,
      scores: humanScores,
      // The sensor ran on every page, but nobody touched the page
      clientHints: { webdriver: false, interactionCount: 0 },
    });
    results.push(await attachToSession(event));
  }
  assert.strictEqual(new Set(results.map((r) => r.sessionId)).size, 1, 'one session');
  assert.strictEqual(results[0].actorType, 'human_browser');
  assert.notStrictEqual(results[5].actorType, 'human_browser');
  assert.ok(results.some((r) => r.revised));

  const stored = await prisma.session.findUnique({ where: { id: results[0].sessionId } });
  assert.strictEqual(stored.eventCount, 6);
  assert.ok(stored.revisionCount >= 1);
  assert.strictEqual(JSON.parse(stored.revisions)[0].from, 'human_browser');
  // Request labels are not changed
  const events = await prisma.event.findMany({ where: { sessionId: stored.id } });
  assert.ok(events.every((e) => e.actorType === 'human_browser'));

  // A different visitor (other User-Agent) gets its own session
  const { event: other } = await dbStore.recordEvent({
    siteId: siteB.id, idempotencyKey: 'idem_sess_other', timestamp: new Date(t0).toISOString(), path: '/', method: 'GET',
    actorType: 'human_browser', activityType: 'page_view', verificationStatus: 'inferred', confidence: 0.7, evidence: '[]',
    trafficCategory: 'human', userAgent: 'Mozilla/5.0 (Macintosh) Safari/605.1.15', ip: '198.51.100.0', statusCode: 200, isDemo: false,
  });
  assert.notStrictEqual((await attachToSession(other)).sessionId, results[0].sessionId);

  const overview = await dbStore.getOverview(siteB.id, false);
  assert.ok(overview.sessions.total >= 2);
  assert.ok(overview.sessions.revised >= 1);
  assert.strictEqual(overview.sessions.recentRevisions[0].from, 'human_browser');
});

test('Sessions - A hosted page view with no sensor beacon is judged again once quiet (DEC-046)', async () => {
  const { attachToSession, rejudgeQuietSessions } = await jiti.import(resolve(__dirname, '../src/lib/sessions.ts'));
  // siteB has sensor events with an IP from the test above. Synthetic fetch: Chrome User-Agent from a data centre, no script.
  const ts = new Date(Date.now() - 60 * 1000);
  const unsure = { human_browser: 0.19, ai_agent: 0.38, automation_tool: 0.42, ai_crawler: 0.01, search_crawler: 0.01 };
  const { event } = await dbStore.recordEvent({
    siteId: siteB.id, idempotencyKey: 'idem_nobeacon', timestamp: ts.toISOString(), path: '/fetched', method: 'GET',
    actorType: 'unknown', activityType: 'page_view', verificationStatus: 'unverified', confidence: 0.4, evidence: '[]',
    trafficCategory: 'generic_bot', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36 nobeacon',
    ip: '3.5.6.0', networkType: 'datacenter', statusCode: 200, isDemo: false, scores: unsure,
  });
  const first = await attachToSession(event);
  assert.strictEqual(first.actorType, 'unknown', 'judged when it arrives, the beacon may still come');
  assert.ok((await rejudgeQuietSessions()) >= 1);
  const stored = await prisma.session.findUnique({ where: { id: first.sessionId } });
  assert.strictEqual(stored.actorType, 'automation_tool');
  assert.ok(JSON.parse(stored.evidence).includes('session:no_beacon_hosted'));
  assert.strictEqual(stored.revisionCount, 1);
  // A second sweep leaves it alone
  assert.strictEqual(await rejudgeQuietSessions(), 0);
});

test('Sessions - toSessionInput marks interaction observed only when behavior fields were stored (DEC-024)', async () => {
  const { toSessionInput } = await jiti.import(resolve(__dirname, '../src/lib/sessions.ts'));
  const row = (hints) => ({ timestamp: new Date(), path: '/', actorType: 'human_browser', verificationStatus: 'inferred', confidence: 0.7, scores: null, clientHints: hints ? JSON.stringify(hints) : null });
  const off = toSessionInput(row({ interactionCount: 0, dwellTimeMs: 3000 }));
  assert.strictEqual(off.ranJs, true);
  assert.strictEqual(off.interactionObserved, false);
  assert.strictEqual(off.interacted, false);
  const on = toSessionInput(row({ mouseEntropy: 1.8, scrollEntropy: 1, interactionCount: 9, pointerSpeedCv: 0.6 }));
  assert.strictEqual(on.interactionObserved, true);
  assert.strictEqual(on.interacted, true);
  assert.strictEqual(toSessionInput(row(null)).ranJs, false);
  assert.strictEqual(toSessionInput({ ...row(null), agentMode: 'search_index' }).agentMode, 'search_index');
});

test('Review queue - unsure identifiers enter after the volume threshold, and approval adds a known fact', async () => {
  const { recordForReview, decideReviewItem, REVIEW_MIN_COUNT } = await jiti.import(resolve(__dirname, '../src/lib/review.ts'));
  await prisma.reviewItem.deleteMany({ where: { siteId: siteA.id } });
  await prisma.knownFact.deleteMany({ where: { kind: 'user_agent_token', value: 'reviewtestbot' } });
  const ua = 'ReviewTestBot/2.1 (+https://bots.example.org)';
  const t0 = Date.now() - 5 * 60 * 1000;
  let item;
  for (let i = 0; i < REVIEW_MIN_COUNT; i++) {
    const { event } = await dbStore.recordEvent({
      siteId: siteA.id, idempotencyKey: `idem_review_${i}`, timestamp: new Date(t0 + i * 1000).toISOString(), path: `/r/${i}`, method: 'GET',
      actorType: 'unknown', activityType: 'unknown', verificationStatus: 'unknown', confidence: 0.4,
      evidence: JSON.stringify(['non_browser_unrecognized_signature', 'ip_datacenter_asn:AS64500']), trafficCategory: 'generic_bot',
      userAgent: ua, ip: '203.0.113.0', statusCode: 200, isDemo: false, networkType: 'datacenter', asn: 64500,
    });
    await recordForReview(event);
    item = await prisma.reviewItem.findUnique({ where: { siteId_kind_key: { siteId: siteA.id, kind: 'user_agent', key: ua } } });
    assert.strictEqual(item.status, i + 1 < REVIEW_MIN_COUNT ? 'collecting' : 'pending', `after ${i + 1} requests`);
  }
  assert.strictEqual(item.count, REVIEW_MIN_COUNT);
  assert.strictEqual(item.suggestedValue, 'ReviewTestBot');
  assert.ok(JSON.parse(item.samples).every((s) => !('ip' in s)), 'samples carry no IP');
  const asnItem = await prisma.reviewItem.findUnique({ where: { siteId_kind_key: { siteId: siteA.id, kind: 'asn', key: '64500' } } });
  assert.strictEqual(asnItem.status, 'pending');

  let reloaded = 0;
  const bad = await decideReviewItem(item.id, { action: 'approve', actorType: 'ai_crawler', actorName: 'ReviewTestBot', factValue: 'NotInTheUA' }, { reloadFacts: async () => { reloaded++; } });
  assert.strictEqual(bad.ok, false);
  const ok = await decideReviewItem(item.id, { action: 'approve', actorType: 'ai_crawler', actorName: 'ReviewTestBot' }, { reloadFacts: async () => { reloaded++; } });
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.item.status, 'approved');
  assert.deepStrictEqual(ok.knownFact.kind, 'user_agent_token');
  assert.strictEqual(reloaded, 1);
  const fact = await prisma.knownFact.findUnique({ where: { kind_value: { kind: 'user_agent_token', value: 'reviewtestbot' } } });
  assert.strictEqual(fact.source, 'review_queue');
  assert.strictEqual(JSON.parse(fact.data).actorType, 'ai_crawler');

  const rejected = await decideReviewItem(asnItem.id, { action: 'reject' }, { reloadFacts: async () => {} });
  assert.strictEqual(rejected.item.status, 'rejected');

  const summary = (await dbStore.getOverview(siteA.id, false)).review;
  assert.strictEqual(summary.approved, 1);
  assert.strictEqual(summary.rejected, 1);

  await prisma.knownFact.deleteMany({ where: { kind: 'user_agent_token', value: 'reviewtestbot' } });
  await prisma.reviewItem.deleteMany({ where: { siteId: siteA.id } });
});

test('Edge fingerprints - stored on the event, queued only for unsure non-browser or datacenter requests, approval adds a known fact', async () => {
  const { recordForReview, decideReviewItem, reviewCandidates, REVIEW_MIN_COUNT } = await jiti.import(resolve(__dirname, '../src/lib/review.ts'));
  await prisma.reviewItem.deleteMany({ where: { siteId: siteA.id } });
  const ja4 = 't13d1516h2_8daaf6152771_b0da82dd1658';
  const base = { actorType: 'unknown', confidence: 0.4, verifiedOrigin: false, asn: null, networkType: 'residential_or_mobile', userAgent: 'Mozilla/5.0 Chrome/128', ja4, ja3: null };

  // A fingerprint on an ordinary browser request is never queued (it would flood the queue).
  assert.strictEqual(reviewCandidates({ ...base, evidence: JSON.stringify(['browser_like_headers']) }).filter((c) => c.kind === 'tls_fingerprint').length, 0);
  // Verified origins and confident labels are not queued either.
  assert.strictEqual(reviewCandidates({ ...base, verifiedOrigin: true, networkType: 'datacenter', evidence: '[]' }).filter((c) => c.kind === 'tls_fingerprint').length, 0);
  assert.strictEqual(reviewCandidates({ ...base, actorType: 'human_browser', confidence: 0.9, networkType: 'datacenter', evidence: '[]' }).filter((c) => c.kind === 'tls_fingerprint').length, 0);
  // Data centre or non-browser: queued, keyed on JA4.
  const dc = reviewCandidates({ ...base, networkType: 'datacenter', evidence: '[]' }).find((c) => c.kind === 'tls_fingerprint');
  assert.strictEqual(dc.key, ja4);
  assert.strictEqual(reviewCandidates({ ...base, ja4: null, ja3: 'a'.repeat(32), evidence: JSON.stringify(['non_browser_unrecognized_signature']) }).find((c) => c.kind === 'tls_fingerprint').key, 'a'.repeat(32));

  let last;
  for (let i = 0; i < REVIEW_MIN_COUNT; i++) {
    const { event } = await dbStore.recordEvent({
      siteId: siteA.id, idempotencyKey: `idem_fp_${i}`, timestamp: new Date(Date.now() - 60000 + i * 1000).toISOString(), path: `/fp/${i}`, method: 'GET',
      actorType: 'unknown', activityType: 'unknown', verificationStatus: 'unknown', confidence: 0.4,
      evidence: JSON.stringify(['non_browser_unrecognized_signature']), trafficCategory: 'generic_bot',
      userAgent: 'FpTestClient/1.0', ip: '203.0.113.0', statusCode: 200, isDemo: false,
      edgeSource: 'fastly', ja4, ja3: 'b'.repeat(32), h2Fingerprint: '1:65536|15663105|0|m,a,s,p', tlsVersion: '1.3', alpn: 'h2',
    });
    last = event;
    await recordForReview(event);
  }
  assert.strictEqual(last.ja4, ja4);
  assert.strictEqual(last.edgeSource, 'fastly');
  assert.strictEqual(last.tlsVersion, '1.3');
  const item = await prisma.reviewItem.findUnique({ where: { siteId_kind_key: { siteId: siteA.id, kind: 'tls_fingerprint', key: ja4 } } });
  assert.strictEqual(item.status, 'pending');
  assert.strictEqual(JSON.parse(item.samples)[0].ja4, ja4);

  const ok = await decideReviewItem(item.id, { action: 'approve', actorType: 'automation_tool', actorName: 'Fp test client' }, { reloadFacts: async () => {} });
  assert.strictEqual(ok.ok, true);
  assert.deepStrictEqual(ok.knownFact, { id: ok.knownFact.id, kind: 'tls_fingerprint', value: ja4 });
  const fact = await prisma.knownFact.findUnique({ where: { kind_value: { kind: 'tls_fingerprint', value: ja4 } } });
  assert.strictEqual(fact.source, 'review_queue');

  await prisma.knownFact.deleteMany({ where: { kind: 'tls_fingerprint', value: ja4 } });
  await prisma.reviewItem.deleteMany({ where: { siteId: siteA.id } });
});

test('Sessions - concurrent first requests from one visitor open one session (DEC-034)', async () => {
  const { attachToSession, KeyedMutex } = await jiti.import(resolve(__dirname, '../src/lib/sessions.ts'));
  const t0 = Date.now() - 3 * 60 * 1000;
  const ua = 'Mozilla/5.0 (X11; Linux x86_64) ConcurrencyTest/1.0';
  const events = [];
  for (let i = 0; i < 8; i++) {
    const { event } = await dbStore.recordEvent({
      siteId: siteB.id, idempotencyKey: `idem_conc_${i}`, timestamp: new Date(t0 + i * 100).toISOString(), path: `/c/${i}`, method: 'GET',
      actorType: 'human_browser', activityType: 'page_view', verificationStatus: 'inferred', confidence: 0.7, evidence: '[]',
      trafficCategory: 'human', userAgent: ua, ip: '198.51.100.77', statusCode: 200, isDemo: false,
    });
    events.push(event);
  }
  const results = await Promise.all(events.map((e) => attachToSession(e)));
  assert.strictEqual(new Set(results.map((r) => r.sessionId)).size, 1, 'one session for eight concurrent first requests');
  const sessions = await prisma.session.findMany({ where: { siteId: siteB.id, key: (await prisma.session.findUnique({ where: { id: results[0].sessionId } })).key } });
  assert.strictEqual(sessions.length, 1);

  // The mutex runs work for one key in order and does not block other keys
  const mutex = new KeyedMutex();
  const order = [];
  await Promise.all([
    mutex.run('a', async () => { await new Promise((r) => setTimeout(r, 30)); order.push('a1'); }),
    mutex.run('a', async () => { order.push('a2'); }),
    mutex.run('b', async () => { order.push('b1'); }),
  ]);
  assert.deepStrictEqual(order, ['b1', 'a1', 'a2']);
  // A failed task does not stop the next one
  await assert.rejects(mutex.run('c', async () => { throw new Error('boom'); }));
  assert.strictEqual(await mutex.run('c', async () => 'ok'), 'ok');
  assert.strictEqual(mutex.tails.size, 0, 'finished keys are dropped');
});
