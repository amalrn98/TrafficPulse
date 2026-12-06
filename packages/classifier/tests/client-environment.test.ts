import { test } from 'node:test';
import assert from 'node:assert';
import { describeClientEnvironment, appPackageFrom, parseBrandHint } from '../src/client-environment';
import { TrafficClassifier } from '../src/classifier';
import { detectReferral } from '../src/referral';
import { KnownFacts } from '../src/facts/known-facts';
import { parseKnownFact } from '../src/facts/parse';
import { isBrowserUa } from '../src/scoring/evidence';
import { FORWARDED_VISITOR_HEADERS } from '../src/headers';

const CHROME_WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CHROME_ANDROID = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const ANDROID_WEBVIEW = 'Mozilla/5.0 (Linux; Android 10; K; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36';
const IOS_SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
const IOS_WEBVIEW = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
const IOS_FACEBOOK = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/490.0.0.38.109;FBBV/658000000]';
const ANDROID_INSTAGRAM = 'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36 Instagram 350.0.0.0.0 Android (34/14; 420dpi; 1080x2400; Google; Pixel 8; shiba; shiba; en_US; 640000000)';

const chromeHints = (platform: string, mobile: boolean, version = '131') => ({
  'sec-ch-ua': `"Google Chrome";v="${version}", "Chromium";v="${version}", "Not_A Brand";v="24"`,
  'sec-ch-ua-mobile': mobile ? '?1' : '?0',
  'sec-ch-ua-platform': `"${platform}"`,
  'accept-language': 'en-US,en;q=0.9',
  'accept-encoding': 'gzip, deflate, br, zstd',
  'sec-fetch-site': 'none',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-dest': 'document',
});

test('client environment: desktop and mobile browsers', () => {
  const win = describeClientEnvironment(CHROME_WIN, chromeHints('Windows', false));
  assert.strictEqual(win.os, 'windows');
  assert.strictEqual(win.browser, 'chrome');
  assert.strictEqual(win.browserVersion, '131');
  assert.strictEqual(win.mobile, false);
  assert.strictEqual(win.inApp, false);
  assert.strictEqual(win.hintOs, 'windows');
  assert.deepStrictEqual(win.mismatches, []);

  const ios = describeClientEnvironment(IOS_SAFARI, {});
  assert.strictEqual(ios.os, 'ios');
  assert.strictEqual(ios.osVersion, '18.1');
  assert.strictEqual(ios.browser, 'safari');
  assert.strictEqual(ios.mobile, true);
  assert.strictEqual(ios.inApp, false);
});

test('client environment: Android WebView with the app package in X-Requested-With', () => {
  const env = describeClientEnvironment(ANDROID_WEBVIEW, { ...chromeHints('Android', true), 'x-requested-with': 'com.openai.chatgpt' });
  assert.strictEqual(env.browser, 'android_webview');
  assert.strictEqual(env.inApp, true);
  assert.strictEqual(env.app, 'ChatGPT');
  assert.strictEqual(env.appPackage, 'com.openai.chatgpt');
  assert.strictEqual(env.inAppBasis, 'x_requested_with');

  const unknownApp = describeClientEnvironment(ANDROID_WEBVIEW, { 'x-requested-with': 'com.example.reader' });
  assert.strictEqual(unknownApp.inApp, true);
  assert.strictEqual(unknownApp.app, undefined);
  assert.strictEqual(unknownApp.appPackage, 'com.example.reader');

  const noPackage = describeClientEnvironment(ANDROID_WEBVIEW, {});
  assert.strictEqual(noPackage.inApp, true);
  assert.strictEqual(noPackage.inAppBasis, 'webview_ua');
});

test('client environment: X-Requested-With from scripts is not an app package', () => {
  assert.strictEqual(appPackageFrom('XMLHttpRequest'), undefined);
  assert.strictEqual(appPackageFrom('com.openai.chatgpt'), 'com.openai.chatgpt');
  const env = describeClientEnvironment(CHROME_WIN, { 'x-requested-with': 'XMLHttpRequest' });
  assert.strictEqual(env.inApp, false);
  // A package on a normal Chrome request is only trusted for known apps
  const chrome = describeClientEnvironment(CHROME_ANDROID, { 'x-requested-with': 'com.example.reader' });
  assert.strictEqual(chrome.inApp, false);
});

test('client environment: iOS in-app browsers', () => {
  const wk = describeClientEnvironment(IOS_WEBVIEW, {});
  assert.strictEqual(wk.browser, 'ios_webview');
  assert.strictEqual(wk.inApp, true);
  assert.strictEqual(wk.inAppBasis, 'webview_ua');
  assert.ok(isBrowserUa(IOS_WEBVIEW), 'WKWebView counts as a browser');

  const fb = describeClientEnvironment(IOS_FACEBOOK, {});
  assert.strictEqual(fb.inApp, true);
  assert.strictEqual(fb.app, 'Facebook');
  assert.strictEqual(fb.inAppBasis, 'ua_token');

  const ig = describeClientEnvironment(ANDROID_INSTAGRAM, {});
  assert.strictEqual(ig.app, 'Instagram');
  assert.strictEqual(ig.os, 'android');
});

test('client environment: User-Agent and client hints must agree', () => {
  assert.deepStrictEqual(describeClientEnvironment(CHROME_WIN, chromeHints('macOS', false)).mismatches, ['platform']);
  assert.deepStrictEqual(describeClientEnvironment(CHROME_ANDROID, chromeHints('Android', false)).mismatches, ['mobile']);
  assert.deepStrictEqual(describeClientEnvironment(CHROME_WIN, chromeHints('Windows', false, '158')).mismatches, ['version']);
  const headless = describeClientEnvironment(CHROME_WIN, {
    'sec-ch-ua': '"Chromium";v="131", "Not.A/Brand";v="24", "HeadlessChrome";v="131"',
    'sec-ch-ua-platform': '"Windows"',
    'sec-ch-ua-mobile': '?0',
  });
  assert.deepStrictEqual(headless.mismatches, ['headless_brand']);
  // Android "desktop site" mode: Linux User-Agent with the Android platform hint
  const desktopMode = describeClientEnvironment('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', chromeHints('Android', false));
  assert.deepStrictEqual(desktopMode.mismatches, []);
});

test('client environment: iOS version from iPhone and iPad User-Agents, in linear time', () => {
  assert.strictEqual(describeClientEnvironment('Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1', {}).osVersion, '17.0');
  const start = Date.now();
  const env = describeClientEnvironment('iPad'.repeat(20000), {});
  assert.strictEqual(env.os, 'ios');
  assert.ok(Date.now() - start < 200, 'no backtracking on repeated tokens');
});

test('client hints: brand list parsing is bounded', () => {
  assert.deepStrictEqual(parseBrandHint('"Google Chrome";v="131", "Chromium";v="131"'), [
    { brand: 'Google Chrome', version: '131' },
    { brand: 'Chromium', version: '131' },
  ]);
  assert.strictEqual(parseBrandHint(Array(50).fill('"A";v="1"').join(', ')).length, 10);
});

test('classifier: client environment is a separate axis on every result', () => {
  const r = TrafficClassifier.classify({ userAgent: CHROME_WIN, headers: chromeHints('Windows', false) });
  assert.strictEqual(r.actorType, 'human_browser');
  assert.strictEqual(r.clientEnvironment?.os, 'windows');
  const bot = TrafficClassifier.classify({ userAgent: 'curl/8.7.1' });
  assert.strictEqual(bot.clientEnvironment?.browser, 'unknown');
});

test('classifier: iOS in-app browser is a human, not unknown', () => {
  const headers = { accept: 'text/html', 'accept-language': 'en-US', 'accept-encoding': 'gzip, deflate, br', 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
  const r = TrafficClassifier.classify({ userAgent: IOS_WEBVIEW, headers });
  assert.strictEqual(r.actorType, 'human_browser');
  assert.ok(r.evidence.some((e) => e.startsWith('in_app_browser')));
});

test('classifier: headless brand in client hints counts as automation', () => {
  const r = TrafficClassifier.classify({
    userAgent: CHROME_WIN,
    headers: { ...chromeHints('Windows', false), 'sec-ch-ua': '"Chromium";v="131", "HeadlessChrome";v="131", "Not.A/Brand";v="24"' },
    enrichment: { network: { networkType: 'datacenter', asn: 14061 } },
  });
  assert.strictEqual(r.actorType, 'automation_tool');
  assert.ok(r.reasonCodes.includes('HEADLESS_CLIENT_HINT'));
});

test('referral: the WebView app package identifies the AI app when there is no referrer', () => {
  assert.deepStrictEqual(detectReferral({ appPackage: 'ai.perplexity.app.android' }), { type: 'ai_answer', source: 'perplexity', via: 'app_package', host: 'ai.perplexity.app.android' });
  assert.strictEqual(detectReferral({ appPackage: 'com.example.reader' }).type, 'direct');
  assert.strictEqual(detectReferral({ appPackage: 'XMLHttpRequest' }).type, 'direct');
  // utm_source and the referrer come first
  assert.strictEqual(detectReferral({ utmSource: 'chatgpt.com', appPackage: 'ai.perplexity.app.android' }).source, 'chatgpt');
  assert.strictEqual(detectReferral({ referer: 'https://www.google.com/', appPackage: 'ai.perplexity.app.android' }).source, 'google');
});

test('known facts: in_app facts are validated and merged', () => {
  const ok = parseKnownFact({ kind: 'in_app', value: 'com.example.reader', data: { match: 'package', app: 'Reader' } });
  assert.ok(ok.ok);
  const token = parseKnownFact({ kind: 'in_app', value: 'ReaderApp/', data: { match: 'ua_token', app: 'Reader' } });
  assert.ok(token.ok);
  assert.ok(!parseKnownFact({ kind: 'in_app', value: 'Not A Package', data: { match: 'package', app: 'X' } }).ok);
  assert.ok(!parseKnownFact({ kind: 'in_app', value: 'ab', data: { match: 'ua_token', app: 'X' } }).ok);
  assert.ok(!parseKnownFact({ kind: 'in_app', value: 'com.example.reader', data: { match: 'regex', app: 'X' } }).ok);

  const facts = KnownFacts.defaults().merge(ok.ok ? ok.input : {}).merge(token.ok ? token.input : {});
  assert.strictEqual(describeClientEnvironment(ANDROID_WEBVIEW, { 'x-requested-with': 'com.example.reader' }, facts).app, 'Reader');
  assert.strictEqual(describeClientEnvironment(IOS_WEBVIEW + ' ReaderApp/2.1', {}, facts).app, 'Reader');
});

test('headers: X-Requested-With is forwarded for in-app detection', () => {
  assert.ok((FORWARDED_VISITOR_HEADERS as readonly string[]).includes('x-requested-with'));
});
