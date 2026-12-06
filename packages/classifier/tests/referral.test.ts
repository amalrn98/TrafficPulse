import { test } from 'node:test';
import assert from 'node:assert';
import { detectReferral } from '../src/referral';
import { KnownFacts } from '../src/facts/known-facts';

test('detectReferral: AI answer engines by referrer', () => {
  assert.deepStrictEqual(detectReferral({ referer: 'https://chatgpt.com/' }), {
    type: 'ai_answer', source: 'chatgpt', via: 'referrer', host: 'chatgpt.com',
  });
  assert.strictEqual(detectReferral({ referer: 'https://www.perplexity.ai/search/abc' }).source, 'perplexity');
  assert.strictEqual(detectReferral({ referer: 'https://gemini.google.com/app' }).type, 'ai_answer');
  assert.strictEqual(detectReferral({ referer: 'android-app://com.openai.chatgpt/' }).source, 'chatgpt');
});

test('detectReferral: the more specific host wins over its parent domain', () => {
  // gemini.google.com is an AI answer, google.com is search
  assert.strictEqual(detectReferral({ referer: 'https://gemini.google.com/' }).type, 'ai_answer');
  assert.strictEqual(detectReferral({ referer: 'https://www.google.com/' }).type, 'search');
  assert.strictEqual(detectReferral({ referer: 'https://news.google.com/' }).type, 'search');
});

test('detectReferral: utm_source is checked before the referrer', () => {
  const r = detectReferral({ referer: 'https://www.google.com/', utmSource: 'chatgpt.com' });
  assert.strictEqual(r.type, 'ai_answer');
  assert.strictEqual(r.via, 'utm_source');
  // Unknown utm values fall through to the referrer
  assert.strictEqual(detectReferral({ referer: 'https://bing.com/', utmSource: 'newsletter' }).type, 'search');
});

test('detectReferral: direct, internal and other', () => {
  assert.deepStrictEqual(detectReferral({}), { type: 'direct', via: 'none' });
  assert.strictEqual(detectReferral({ referer: 'not a url' }).type, 'direct');
  assert.strictEqual(detectReferral({ referer: 'https://blog.example.com/x', siteHost: 'example.com' }).type, 'direct');
  const other = detectReferral({ referer: 'https://someblog.net/post' });
  assert.strictEqual(other.type, 'other');
  assert.strictEqual(other.host, 'someblog.net');
  // A bare TLD is never matched as a parent domain
  assert.strictEqual(detectReferral({ referer: 'https://evil.com/' }).type, 'other');
});

test('KnownFacts.merge adds runtime facts without changing the defaults', () => {
  const base = KnownFacts.defaults();
  const merged = base.merge({
    referrers: [{ domain: 'newai.example', source: 'newai', type: 'ai_answer' }],
    hostingAsns: [{ asn: 64500, org: 'Test Hosting', kind: 'hosting' }],
    identifiers: [
      { kind: 'user_agent_token', value: 'AcmeAgent', actorType: 'ai_agent', actorName: 'AcmeAgent', source: 'review_queue' },
      { kind: 'user_agent_token', value: 'ab', actorType: 'ai_agent', actorName: 'too-short', source: 'admin_api' },
      { kind: 'ip_cidr', value: '198.51.100.0/24', actorType: 'ai_crawler', actorName: 'AcmeCrawler', source: 'admin_api' },
    ],
    vendorCidrs: { Perplexity: ['203.0.113.0/24'] },
  });

  assert.strictEqual(detectReferral({ referer: 'https://newai.example/' }, merged).source, 'newai');
  assert.strictEqual(detectReferral({ referer: 'https://newai.example/' }, base).type, 'other');
  assert.strictEqual(merged.hostingAsn(64500)?.org, 'Test Hosting');
  assert.strictEqual(base.hostingAsn(64500), undefined);
  assert.strictEqual(merged.hostingAsn(16509)?.kind, 'cloud');

  const hits = merged.matchIdentifiers('Mozilla/5.0 acmeagent/2.0', '198.51.100.7', undefined);
  assert.deepStrictEqual(hits.map((h) => h.actorName).sort(), ['AcmeAgent', 'AcmeCrawler']);
  assert.strictEqual(merged.matchIdentifiers('xx ab xx', undefined, undefined).length, 0);

  assert.strictEqual(merged.matchVendorRange('203.0.113.9', 'Perplexity').matches, true);
  assert.strictEqual(base.matchVendorRange('203.0.113.9', 'Perplexity').matches, false);
});

test('KnownFacts: rDNS rules are found by bot identifier', () => {
  const facts = KnownFacts.defaults();
  const suffixes = facts.rdnsRuleFor('Googlebot')?.suffixes ?? [];
  assert.ok(suffixes.some((s) => s === '.googlebot.com'));
  assert.strictEqual(facts.rdnsRuleFor('GPTBot'), undefined);
});

test('parseKnownFact: accepts valid facts and refuses broad or malformed ones', async () => {
  const { parseKnownFact, combineFactInputs } = await import('../src/facts/parse');
  const ok = [
    parseKnownFact({ kind: 'referrer', value: 'Chat.NewAI.example', data: { source: 'newai', type: 'ai_answer' } }),
    parseKnownFact({ kind: 'utm_source', value: 'newai', data: '{"source":"newai","type":"ai_answer"}' }),
    parseKnownFact({ kind: 'hosting_asn', value: 'AS64500', data: { org: 'Example Hosting', kind: 'hosting' } }),
    parseKnownFact({ kind: 'rdns', value: 'ExampleBot', data: { actorFamily: 'GenericCrawler', suffixes: ['.crawl.example.com'] } }),
    parseKnownFact({ kind: 'vendor_cidr', value: '203.0.113.0/24', data: { actorFamily: 'Perplexity' } }),
    parseKnownFact({ kind: 'user_agent_token', value: 'AcmeAgent', data: { actorType: 'ai_agent', actorName: 'AcmeAgent' }, source: 'review_queue' }),
    parseKnownFact({ kind: 'ip_cidr', value: '2001:db8::/32', data: { actorType: 'ai_crawler', actorName: 'Acme' } }),
    parseKnownFact({ kind: 'asn', value: '64501', data: { actorType: 'automation_tool', actorName: 'Scraper Net' } }),
  ];
  for (const r of ok) assert.strictEqual(r.ok, true, JSON.stringify(r));
  const first = ok[0];
  assert.ok(first.ok && first.key === 'chat.newai.example');

  const bad: Array<[string, string, unknown]> = [
    ['nope', 'x', {}],
    ['referrer', 'not a host', { source: 'x', type: 'ai_answer' }],
    ['referrer', 'example.com', { source: 'x', type: 'direct' }],
    ['ip_cidr', '0.0.0.0/0', { actorType: 'ai_agent', actorName: 'x' }],
    ['ip_cidr', '10.0.0.0/4', { actorType: 'ai_agent', actorName: 'x' }],
    ['user_agent_token', 'abc', { actorType: 'ai_agent', actorName: 'x' }],
    ['user_agent_token', 'AcmeAgent', { actorType: 'robot', actorName: 'x' }],
    ['rdns', 'Bot', { actorFamily: 'Google', suffixes: ['.com'] }],
    ['asn', 'ASX', { actorType: 'ai_agent', actorName: 'x' }],
    ['hosting_asn', '64500', 'not json'],
  ];
  for (const [kind, value, data] of bad) {
    assert.strictEqual(parseKnownFact({ kind, value, data }).ok, false, `${kind} ${value} should be refused`);
  }

  const merged = combineFactInputs(ok.map((r) => (r.ok ? r.input : {})));
  assert.strictEqual(merged.identifiers?.length, 3);
  assert.deepStrictEqual(merged.vendorCidrs, { Perplexity: ['203.0.113.0/24'] });
});
