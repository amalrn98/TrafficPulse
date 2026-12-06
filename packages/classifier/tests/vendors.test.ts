import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AI_VENDORS, VENDOR_MODES, renderVendorCoverage, vendorAgentForIdentifier } from '../src/facts/vendors';
import { BOT_RULES } from '../src/signatures';
import { detectReferral } from '../src/referral';
import { ANDROID_PACKAGE_RE } from '../src/facts/parse';
import { TrafficClassifier } from '../src/classifier';
import { describeClientEnvironment } from '../src/client-environment';

test('vendors: every vendor lists each of the five modes exactly once', () => {
  assert.strictEqual(new Set(AI_VENDORS.map((v) => v.id)).size, AI_VENDORS.length);
  for (const v of AI_VENDORS) {
    for (const mode of VENDOR_MODES) {
      const has = mode === 'app_link_click' ? !!v.app : v.agents.some((a) => a.mode === mode);
      const gap = v.gaps[mode] !== undefined;
      assert.ok(has !== gap, `${v.id} ${mode}: expected an entry or a gap, not both or neither`);
    }
  }
});

test('vendors: declared agents match a User-Agent rule with the same family and category', () => {
  const expectedCategory: Record<string, string> = { training_crawl: 'llm_training', search_index: 'ai_agent', user_fetch: 'ai_agent', browser_agent: 'ai_agent' };
  for (const v of AI_VENDORS) {
    for (const a of v.agents) {
      if (!a.identifier) continue;
      const rule = BOT_RULES.find((r) => r.identifier === a.identifier);
      assert.ok(rule, `${v.id}: no rule for ${a.identifier}`);
      assert.strictEqual(rule!.actorFamily, v.actorFamily, a.identifier);
      assert.strictEqual(rule!.category, expectedCategory[a.mode], a.identifier);
      assert.strictEqual(vendorAgentForIdentifier(a.identifier)?.vendor.id, v.id);
    }
  }
});

test('vendors: a vendor that publishes no ranges has no range-verified agent', () => {
  for (const v of AI_VENDORS) {
    if (v.publishesIpRanges) continue;
    for (const a of v.agents) assert.ok(!a.verification.includes('ip_ranges'), `${v.id} ${a.name}`);
  }
  // Vendors without published ranges are covered too, including Chinese and European labs
  for (const id of ['deepseek', 'bytedance', 'alibaba', 'moonshot', 'baidu', 'zhipu', 'mistral']) {
    assert.ok(AI_VENDORS.some((v) => v.id === id && !v.publishesIpRanges), id);
  }
});

test('vendors: every app referrer, utm_source and package is a known AI referral', () => {
  for (const v of AI_VENDORS) {
    if (!v.app) continue;
    for (const host of v.app.referrers) {
      const r = detectReferral({ referer: `https://${host}/c/1` });
      assert.deepStrictEqual([r.type, r.source], ['ai_answer', v.app.source], host);
    }
    for (const value of v.app.utmSources) {
      assert.strictEqual(detectReferral({ utmSource: value }).source, v.app.source, value);
    }
    for (const pkg of v.app.androidPackages) {
      assert.match(pkg, ANDROID_PACKAGE_RE);
      assert.strictEqual(detectReferral({ referer: `android-app://${pkg}/` }).source, v.app.source, pkg);
      assert.strictEqual(detectReferral({ appPackage: pkg }).source, v.app.source, pkg);
      const env = describeClientEnvironment('Mozilla/5.0 (Linux; Android 14; K; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36', { 'x-requested-with': pkg });
      assert.strictEqual(env.app, v.app.app, pkg);
    }
  }
});

test('vendors: referrals the first harness run missed are now known', () => {
  assert.strictEqual(detectReferral({ referer: 'https://www.doubao.com/chat/' }).source, 'doubao');
  assert.strictEqual(detectReferral({ referer: 'android-app://com.google.android.apps.bard/' }).source, 'gemini');
  assert.strictEqual(detectReferral({ appPackage: 'ai.x.grok' }).source, 'grok');
  // A subdomain AI host wins over its search-engine parent
  assert.deepStrictEqual([detectReferral({ referer: 'https://yiyan.baidu.com/' }).type, detectReferral({ referer: 'https://www.baidu.com/s?wd=x' }).type], ['ai_answer', 'search']);
});

test('classifier: declared agents carry the vendor and mode; search indexers keep their actor label', () => {
  const search = TrafficClassifier.classify({ userAgent: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot' });
  assert.strictEqual(search.actorType, 'ai_agent');
  assert.strictEqual(search.vendorId, 'openai');
  assert.strictEqual(search.agentMode, 'search_index');

  const train = TrafficClassifier.classify({ userAgent: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)' });
  assert.strictEqual(train.vendorId, 'anthropic');
  assert.strictEqual(train.agentMode, 'training_crawl');

  const meta = TrafficClassifier.classify({ userAgent: 'meta-webindexer/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)' });
  assert.strictEqual(meta.agentMode, 'search_index');

  const human = TrafficClassifier.classify({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    headers: { accept: 'text/html', 'accept-language': 'en-US', 'accept-encoding': 'gzip, deflate, br', 'sec-fetch-mode': 'navigate' },
  });
  assert.strictEqual(human.vendorId, undefined);
  assert.strictEqual(human.agentMode, undefined);
});

test('docs/VENDORS.md is generated from the registry and up to date', () => {
  const doc = readFileSync(resolve(__dirname, '../../../../docs/VENDORS.md'), 'utf8');
  assert.strictEqual(doc, renderVendorCoverage() + '\n', 'run: node scripts/vendor-coverage.mjs');
});

test('Google-Agent: both documented User-Agent strings are declared browser agents, unverified without a signature or a range', () => {
  const uas = [
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko; compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent) Chrome/131.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)',
  ];
  for (const userAgent of uas) {
    const r = TrafficClassifier.classify({ userAgent, ip: '203.0.113.5' });
    assert.strictEqual(r.actorType, 'ai_agent');
    assert.strictEqual(r.botIdentifier, 'Google-Agent');
    assert.strictEqual(r.agentMode, 'browser_agent');
    assert.strictEqual(r.vendorId, 'google');
    assert.strictEqual(r.verificationStatus, 'unverified');
  }
  // A plain Chrome User-Agent is not affected
  const chrome = TrafficClassifier.classify({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', ip: '203.0.113.5' });
  assert.notStrictEqual(chrome.botIdentifier, 'Google-Agent');
});

test('Google-Agent: signature result decides the status, a failed signature is not hidden by the rule match', () => {
  const userAgent = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko; compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent) Chrome/131.0.0.0 Safari/537.36';
  const sig = (status: 'verified' | 'invalid' | 'replayed') => TrafficClassifier.classify({ userAgent, ip: '203.0.113.5', enrichment: { signature: { agent: 'https://agent.bot.goog', keyid: 'k', status } } });
  const ok = sig('verified');
  assert.strictEqual(ok.verificationStatus, 'verified');
  assert.ok(ok.reasonCodes.includes('SIGNED_AGENT_VERIFIED'));
  for (const status of ['invalid', 'replayed'] as const) {
    const r = sig(status);
    assert.strictEqual(r.verificationStatus, 'unverified', status);
    assert.ok(r.reasonCodes.includes('SIGNED_AGENT_FAILED'), status);
    assert.ok(r.evidence.includes(`web_bot_auth_${status}:https://agent.bot.goog`), status);
  }
  // Range verification is family wide (DEC-028): a Googlebot address verifies this User-Agent too
  const ranged = TrafficClassifier.classify({ userAgent, ip: '2001:4860:4801:10::5' });
  assert.strictEqual(ranged.verificationStatus, 'verified');
});
