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
const { prisma } = await jiti.import(resolve(__dirname, '../src/lib/prisma.ts'));
const { KnownFactsStore } = await jiti.import(resolve(__dirname, '../src/lib/known-facts-store.ts'));
const { enrichRequest } = await jiti.import(resolve(__dirname, '../src/lib/enrichment.ts'));
const { TrafficClassifier, detectReferral } = await jiti.import(resolve(__dirname, '../../../packages/classifier/src/index.ts'));

const TEST_SOURCE = 'test_suite';

before(async () => {
  await prisma.knownFact.deleteMany({ where: { source: TEST_SOURCE } });
});

after(async () => {
  await prisma.knownFact.deleteMany({ where: { source: TEST_SOURCE } });
  await prisma.$disconnect();
});

test('KnownFactsStore applies stored facts without a release and skips invalid rows', async () => {
  const store = new KnownFactsStore(60_000);
  const before = await store.get();
  assert.strictEqual(detectReferral({ referer: 'https://answers.newai-test.example/' }, before).type, 'other');

  await prisma.knownFact.createMany({
    data: [
      { kind: 'referrer', value: 'answers.newai-test.example', data: JSON.stringify({ source: 'newai', type: 'ai_answer' }), source: TEST_SOURCE },
      { kind: 'user_agent_token', value: 'tp-test-agent', data: JSON.stringify({ actorType: 'ai_agent', actorName: 'TP-Test-Agent' }), source: TEST_SOURCE },
      { kind: 'ip_cidr', value: '0.0.0.0/0', data: JSON.stringify({ actorType: 'ai_agent', actorName: 'Too-Broad' }), source: TEST_SOURCE },
      { kind: 'referrer', value: 'disabled-test.example', data: JSON.stringify({ source: 'x', type: 'ai_answer' }), source: TEST_SOURCE, enabled: false },
    ],
  });

  await store.reloadNow();
  const facts = await store.get();
  assert.strictEqual(detectReferral({ referer: 'https://answers.newai-test.example/' }, facts).source, 'newai');
  assert.strictEqual(detectReferral({ referer: 'https://disabled-test.example/' }, facts).type, 'other');
  assert.ok(store.stats().invalidRows >= 1, 'the /0 range must be refused');

  const r = TrafficClassifier.classify({ userAgent: 'Mozilla/5.0 TP-Test-Agent/1.0', ip: '192.0.2.10' }, facts);
  assert.strictEqual(r.actorType, 'ai_agent');
  assert.strictEqual(r.actorName, 'TP-Test-Agent');

  // The too-broad CIDR did not turn arbitrary traffic into an agent
  const other = TrafficClassifier.classify({ userAgent: 'curl/8.0', ip: '192.0.2.10' }, facts);
  assert.strictEqual(other.actorType, 'automation_tool');
});

test('enrichRequest reports referral and leaves network unknown without an ASN table', async () => {
  const store = new KnownFactsStore(60_000);
  const facts = await store.get();
  const out = await enrichRequest({
    userAgent: 'Mozilla/5.0 Chrome/131.0',
    ip: '24.0.0.5',
    referer: 'https://chatgpt.com/',
    siteHost: 'example.com',
    facts,
  });
  assert.strictEqual(out.referral.type, 'ai_answer');
  assert.strictEqual(out.enrichment.referral.source, 'chatgpt');
  assert.strictEqual(out.network.networkType, 'unknown');
  assert.strictEqual(out.enrichment.rdns, undefined, 'no reverse DNS for undeclared browsers');
});
