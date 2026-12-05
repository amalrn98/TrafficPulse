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
  assert.deepStrictEqual(facts.rdnsRuleFor('Googlebot')?.suffixes.includes('.googlebot.com'), true);
  assert.strictEqual(facts.rdnsRuleFor('GPTBot'), undefined);
});
