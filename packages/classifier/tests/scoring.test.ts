import { test } from 'node:test';
import assert from 'node:assert';
import { TrafficClassifier } from '../src/classifier';
import { KnownFacts } from '../src/facts/known-facts';
import { REASON_CODES, RequestMetadata } from '../src/types';
import { combineEvidence, LABEL_THRESHOLD } from '../src/scoring/combine';

const CHROME_WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const FIREFOX = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0';

/** Headers a real Chrome sends on a top-level navigation. */
const CHROME_NAV_HEADERS = {
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'accept-language': 'en-US,en;q=0.9',
  'accept-encoding': 'gzip, deflate, br, zstd',
  'sec-ch-ua': '"Chromium";v="131", "Google Chrome";v="131"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"',
  'sec-fetch-site': 'none',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-dest': 'document',
  'sec-fetch-user': '?1',
};

function classify(meta: RequestMetadata, facts?: KnownFacts) {
  return TrafficClassifier.classify(meta, facts);
}

test('Scoring: consistent Chrome navigation from a home network is human', () => {
  const r = classify({
    userAgent: CHROME_WIN,
    ip: '24.0.0.5',
    headers: CHROME_NAV_HEADERS,
    enrichment: { network: { networkType: 'residential_or_mobile', asn: 7922 } },
  });
  assert.strictEqual(r.actorType, 'human_browser');
  assert.strictEqual(r.verificationStatus, 'claimed');
  assert.strictEqual(r.decidedBy, 'evidence_scoring');
  assert.ok(r.evidence.some((e) => e.startsWith('ip_residential_or_mobile_network')));
  assert.ok(r.confidence <= 0.75, 'a human label without interaction stays in the claimed tier');
});

test('Scoring: the same browser from a datacenter is no longer labeled human', () => {
  const r = classify({
    userAgent: CHROME_WIN,
    ip: '3.5.6.7',
    headers: CHROME_NAV_HEADERS,
    enrichment: { network: { networkType: 'datacenter', asn: 16509 } },
  });
  assert.notStrictEqual(r.actorType, 'human_browser');
  assert.strictEqual(r.actorType, 'unknown', 'agent vs automation is unclear, so the honest answer is unknown');
  assert.ok(r.reasonCodes.includes(REASON_CODES.DATACENTER_IP));
  assert.ok(r.reasonCodes.includes(REASON_CODES.LOW_EVIDENCE));
  assert.ok(r.confidence <= 0.4);
  assert.ok(r.scores && r.scores.human_browser! < 0.3);
});

test('Scoring: datacenter browser with hand-built headers is automation', () => {
  const r = classify({
    userAgent: CHROME_WIN,
    ip: '3.5.6.7',
    headers: { ...CHROME_NAV_HEADERS, 'sec-ch-ua-platform': '"Linux"', 'sec-fetch-site': '', 'sec-fetch-mode': '', 'sec-fetch-dest': '' },
    enrichment: { network: { networkType: 'datacenter', asn: 16509 } },
  });
  assert.strictEqual(r.actorType, 'automation_tool');
  assert.strictEqual(r.verificationStatus, 'inferred');
  assert.ok(r.reasonCodes.includes(REASON_CODES.HEADER_INCONSISTENT));
  assert.ok(r.evidence.some((e) => e.startsWith('platform_hint_mismatch:windows!=linux')));
});

test('Scoring: an undeclared browser agent on an AI vendor network is an AI agent', () => {
  // A normal Chrome User-Agent, but the IP is in OpenAI's published range.
  const r = classify({ userAgent: CHROME_WIN, ip: '74.7.227.10', headers: CHROME_NAV_HEADERS });
  assert.strictEqual(r.actorType, 'ai_agent');
  assert.strictEqual(r.actorFamily, 'OpenAI');
  assert.strictEqual(r.verificationStatus, 'inferred');
  assert.strictEqual(r.category, 'ai_agent');
  assert.ok(r.reasonCodes.includes(REASON_CODES.AI_VENDOR_IP));
});

test('Scoring: client hints on a Firefox User-Agent count as spoofing', () => {
  const clean = classify({ userAgent: FIREFOX, headers: { 'accept-language': 'en-US' } });
  assert.strictEqual(clean.actorType, 'human_browser');

  const spoofed = classify({
    userAgent: FIREFOX,
    headers: { 'accept-language': 'en-US', 'sec-ch-ua': '"Chromium";v="131"' },
    enrichment: { network: { networkType: 'datacenter' } },
  });
  assert.strictEqual(spoofed.actorType, 'automation_tool');
  assert.ok(spoofed.evidence.includes('client_hints_on_non_chromium_ua'));
});

test('Scoring: headers from older middleware (no accept-encoding) are not flagged for missing fetch metadata', () => {
  const r = classify({
    userAgent: CHROME_WIN,
    headers: { accept: 'text/html', 'accept-language': 'en-US', 'sec-ch-ua': '"Chromium";v="131"' },
  });
  assert.ok(!r.evidence.includes('client_hints_without_fetch_metadata'));
  assert.strictEqual(r.actorType, 'human_browser');
});

test('Scoring: an AI referral is recorded but does not change the label', () => {
  const base = { userAgent: CHROME_WIN, headers: CHROME_NAV_HEADERS };
  const a = classify(base);
  const b = classify({ ...base, enrichment: { referral: { type: 'ai_answer', source: 'chatgpt' } } });
  assert.strictEqual(a.actorType, b.actorType);
  assert.deepStrictEqual(a.scores, b.scores);
  assert.ok(b.evidence.includes('referred_by_ai_answer:chatgpt'));
});

test('Fast path: reverse DNS verifies a crawler outside the bundled ranges, and failures are flagged', () => {
  const ua = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
  const ok = classify({ userAgent: ua, ip: '203.0.113.50', enrichment: { rdns: { status: 'verified', hostname: 'crawl-203-0-113-50.googlebot.com' } } });
  assert.strictEqual(ok.verificationStatus, 'verified');
  assert.strictEqual(ok.verifiedOrigin, true);
  assert.ok(ok.reasonCodes.includes(REASON_CODES.RDNS_VERIFIED));

  const bad = classify({ userAgent: ua, ip: '203.0.113.50', enrichment: { rdns: { status: 'failed', reason: 'suffix_mismatch' } } });
  assert.strictEqual(bad.verificationStatus, 'unverified');
  assert.ok(bad.reasonCodes.includes(REASON_CODES.RDNS_FAILED));
  assert.strictEqual(bad.actorType, 'search_crawler');

  // A DNS error is not evidence either way
  const err = classify({ userAgent: 'Applebot/0.1', ip: '203.0.113.50', enrichment: { rdns: { status: 'error', reason: 'timeout' } } });
  assert.strictEqual(err.verificationStatus, 'claimed');
});

test('Fast path: hard evidence wins over scoring', () => {
  // Verified GPTBot stays verified even with datacenter network evidence
  const r = classify({
    userAgent: 'GPTBot/1.2',
    ip: '74.7.227.10',
    enrichment: { network: { networkType: 'datacenter', asn: 8075 } },
  });
  assert.strictEqual(r.verificationStatus, 'verified');
  assert.strictEqual(r.decidedBy, 'fast_path');
  assert.strictEqual(r.scores, undefined);
});

test('Fast path: identifiers approved in the review queue are recognized immediately', () => {
  const facts = KnownFacts.defaults().merge({
    identifiers: [
      { kind: 'user_agent_token', value: 'AcmeResearchAgent', actorType: 'ai_agent', actorName: 'AcmeResearchAgent', source: 'review_queue' },
      { kind: 'ip_cidr', value: '198.51.100.0/24', actorType: 'ai_crawler', actorName: 'AcmeCrawler', actorFamily: 'GenericCrawler', source: 'review_queue' },
      { kind: 'asn', value: 'AS64500', actorType: 'automation_tool', actorName: 'Acme Scraping Network', source: 'admin_api' },
    ],
  });

  const ua = classify({ userAgent: 'Mozilla/5.0 AcmeResearchAgent/1.0', ip: '192.0.2.1' }, facts);
  assert.strictEqual(ua.actorType, 'ai_agent');
  assert.strictEqual(ua.verificationStatus, 'claimed');
  assert.ok(ua.reasonCodes.includes(REASON_CODES.APPROVED_IDENTIFIER));

  const cidr = classify({ userAgent: CHROME_WIN, ip: '198.51.100.20' }, facts);
  assert.strictEqual(cidr.actorType, 'ai_crawler');
  assert.strictEqual(cidr.verificationStatus, 'verified');
  assert.strictEqual(cidr.actorName, 'AcmeCrawler');

  const asn = classify({ userAgent: CHROME_WIN, ip: '192.0.2.9', enrichment: { network: { networkType: 'datacenter', asn: 64500 } } }, facts);
  assert.strictEqual(asn.actorType, 'automation_tool');
  assert.strictEqual(asn.verificationStatus, 'inferred');

  // Without the facts, the same UA is just an unknown browser-ish client
  assert.notStrictEqual(classify({ userAgent: 'Mozilla/5.0 AcmeResearchAgent/1.0', ip: '192.0.2.1' }).actorType, 'ai_agent');
});

test('Signatures: current AI agent User-Agents are recognized', () => {
  const cases: Array<[string, string, string]> = [
    ['Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +Claude-User@anthropic.com)', 'Claude-User', 'ai_agent'],
    ['Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)', 'Perplexity-User', 'ai_agent'],
    ['Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; MistralAI-User/1.0; +https://docs.mistral.ai/robots)', 'MistralAI-User', 'ai_agent'],
    ['meta-externalfetcher/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)', 'Meta-ExternalFetcher', 'ai_agent'],
    ['Mozilla/5.0 (compatible; GoogleOther)', 'GoogleOther', 'search_crawler'],
  ];
  for (const [ua, name, type] of cases) {
    const r = classify({ userAgent: ua });
    assert.strictEqual(r.botIdentifier, name, ua);
    assert.strictEqual(r.actorType, type, ua);
  }
});

test('combineEvidence: scores sum to 1 and a weak lead is not decisive', () => {
  const none = combineEvidence([]);
  const sum = Object.values(none.scores).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 0.01);
  assert.ok(none.topScore < LABEL_THRESHOLD);
  assert.strictEqual(none.decisive, false);

  const strong = combineEvidence([{ id: 'x', weights: { automation_tool: 6 } }]);
  assert.strictEqual(strong.top, 'automation_tool');
  assert.strictEqual(strong.decisive, true);
});

test('Scoring output is deterministic and explains itself', () => {
  const meta = { userAgent: CHROME_WIN, ip: '3.5.6.7', headers: CHROME_NAV_HEADERS, enrichment: { network: { networkType: 'datacenter' as const, asn: 16509 } } };
  const a = classify(meta);
  const b = classify(meta);
  assert.deepStrictEqual({ ...a, classifiedAt: '' }, { ...b, classifiedAt: '' });
  assert.ok(a.evidence.includes('ip_datacenter_network:AS16509'));
});
