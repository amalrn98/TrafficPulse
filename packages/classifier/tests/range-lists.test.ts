import { test } from 'node:test';
import assert from 'node:assert';
import { TrafficClassifier } from '../src/classifier';
import { VERIFIED_NETWORKS, isIpInCidr, parseIpv4 } from '../src/ip-ranges';

/** First IPv4 address of the first range that only this list contains. */
function addressOnlyIn(family: string, list: string): { ip: string; cidr: string } {
  const info = VERIFIED_NETWORKS[family];
  const others = new Set(Object.entries(info.lists || {}).filter(([n]) => n !== list).flatMap(([, l]) => l.cidrs));
  const cidr = info.lists![list].cidrs.find((c) => !others.has(c) && !c.includes(':') && parseIpv4(c.split('/')[0]) !== null);
  assert.ok(cidr, `${family} ${list} has a range no other list contains`);
  const base = cidr!.split('/')[0].split('.').map(Number);
  // A single-address range is its own address; a larger one gets the next address.
  if (!cidr!.endsWith('/32')) base[3] += 1;
  return { ip: base.join('.'), cidr: cidr! };
}

const CASES: Array<{ family: string; list: string; userAgent: string; bot: string }> = [
  { family: 'OpenAI', list: 'OAI-SearchBot', userAgent: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot', bot: 'OAI-SearchBot' },
  { family: 'OpenAI', list: 'ChatGPT-User', userAgent: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot', bot: 'ChatGPT-User' },
  { family: 'Perplexity', list: 'Perplexity-User', userAgent: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)', bot: 'Perplexity-User' },
  { family: 'Perplexity', list: 'PerplexityBot', userAgent: 'Mozilla/5.0 (compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)', bot: 'PerplexityBot' },
];

for (const c of CASES) {
  test(`range lists: an address only in the ${c.list} list verifies the ${c.bot} claim`, () => {
    const { ip, cidr } = addressOnlyIn(c.family, c.list);
    // The address is in no other list of the family, so only this list can have matched it.
    for (const [name, l] of Object.entries(VERIFIED_NETWORKS[c.family].lists!)) {
      if (name !== c.list) assert.ok(!l.cidrs.some((x) => isIpInCidr(ip, x)), `${ip} is also in ${name}`);
    }
    const r = TrafficClassifier.classify({ userAgent: c.userAgent, ip });
    assert.strictEqual(r.botIdentifier, c.bot);
    assert.strictEqual(r.verificationStatus, 'verified');
    assert.ok(r.evidence.includes(`verified_cidr:${cidr}`));
    assert.ok(r.evidence.includes(`verified_list:${c.list}`));
  });
}

test('range lists: the family cidrs are the union of its lists', () => {
  for (const [key, info] of Object.entries(VERIFIED_NETWORKS)) {
    if (!info.lists) continue;
    const union = new Set(Object.values(info.lists).flatMap((l) => l.cidrs));
    assert.deepStrictEqual(new Set(info.cidrs), union, key);
  }
});

test('range lists: a claim from the same family but an address outside every list stays unverified', () => {
  const r = TrafficClassifier.classify({
    userAgent: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot',
    ip: '203.0.113.9',
  });
  assert.strictEqual(r.verificationStatus, 'unverified');
  assert.ok(!r.evidence.some((e) => e.startsWith('verified_list:')));
});

test('range lists: a claim from an address in another list of the same family still verifies, and the evidence names that list', () => {
  // DEC-028: verification is family wide. The mismatch is visible in the evidence, not in the status.
  const { ip } = addressOnlyIn('OpenAI', 'GPTBot');
  const r = TrafficClassifier.classify({
    userAgent: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot',
    ip,
  });
  assert.strictEqual(r.botIdentifier, 'ChatGPT-User');
  assert.strictEqual(r.verificationStatus, 'verified');
  assert.ok(r.evidence.includes('verified_list:GPTBot'));
  assert.ok(!r.evidence.includes('verified_list:ChatGPT-User'));
});
