import { test } from 'node:test';
import assert from 'node:assert';
import * as vm from 'node:vm';
import { STEALTH_PATCH_NAMES, stealthScript } from '../src/drivers/stealth';
import { openBrowserDriver } from '../src/drivers/browser';
import { TestSite } from '../src/site';
import { buildMatrix } from '../src/matrix';
import { loadTrackerScript } from '../src/run';

/** A bare environment shaped like headless Chromium before patching: webdriver true, nothing else present. */
function headlessWindow(): vm.Context {
  const ctx = vm.createContext({});
  vm.runInContext(`
    function Navigator() {}
    Object.defineProperty(Navigator.prototype, 'webdriver', { get: (function () { return true; }).bind(null), configurable: true, enumerable: true });
    Object.defineProperty(Navigator.prototype, 'plugins', { get: (function () { return []; }).bind(null), configurable: true, enumerable: true });
    Object.defineProperty(Navigator.prototype, 'languages', { get: (function () { return []; }).bind(null), configurable: true, enumerable: true });
    Object.defineProperty(Navigator.prototype, 'userAgent', { get: (function () { return 'HeadlessChrome'; }).bind(null), configurable: true, enumerable: true });
    var navigator = new Navigator();
    var window = this;
    window.innerWidth = 1280; window.innerHeight = 720;
    Object.defineProperty(window, 'outerWidth', { get: (function () { return 0; }).bind(null), configurable: true, enumerable: true });
    Object.defineProperty(window, 'outerHeight', { get: (function () { return 0; }).bind(null), configurable: true, enumerable: true });
  `, ctx);
  return ctx;
}

// The sensor's own "looks native" check, copied from apps/dashboard/public/trafficpulse.js
const SENSOR_CHECK = `(function (nav) {
  try {
    if (Object.getOwnPropertyNames(nav).length > 0) return false;
    var proto = Object.getPrototypeOf(nav);
    var names = ['webdriver', 'languages', 'plugins'];
    for (var i = 0; i < names.length; i++) {
      var desc = Object.getOwnPropertyDescriptor(proto, names[i]);
      if (desc && desc.get && !/\\[native code\\]/.test(Function.prototype.toString.call(desc.get))) return false;
    }
    return true;
  } catch (e) { return true; }
})(navigator)`;

test('stealth script: each patch changes the signal the sensor reads', () => {
  const ctx = headlessWindow();
  const before = vm.runInContext('JSON.stringify([navigator.webdriver, navigator.plugins.length, navigator.languages.length, window.outerWidth, !!window.chrome])', ctx);
  assert.deepStrictEqual(JSON.parse(before), [true, 0, 0, 0, false]);
  vm.runInContext(stealthScript(), ctx);
  const after = vm.runInContext('JSON.stringify([navigator.webdriver, navigator.plugins.length > 0, navigator.languages.length > 0, window.outerWidth > 0 && window.outerHeight > 0, !!window.chrome])', ctx);
  assert.deepStrictEqual(JSON.parse(after), [false, true, true, true, true]);
});

test('stealth script: native_tostring hides the patched getters from the sensor check, and leaving it out does not', () => {
  const withCover = headlessWindow();
  assert.strictEqual(vm.runInContext(SENSOR_CHECK, withCover), true, 'unpatched navigator looks native');
  vm.runInContext(stealthScript(), withCover);
  assert.strictEqual(vm.runInContext(SENSOR_CHECK, withCover), true);
  assert.strictEqual(vm.runInContext('Object.getOwnPropertyNames(navigator).length', withCover), 0, 'patches are on the prototype');

  const without = headlessWindow();
  vm.runInContext(stealthScript(STEALTH_PATCH_NAMES.filter((n) => n !== 'native_tostring')), without);
  assert.strictEqual(vm.runInContext(SENSOR_CHECK, without), false, 'a patched getter without the cover-up is visible');
});

test('stealth script: patch selection and unknown names', () => {
  const ctx = headlessWindow();
  vm.runInContext(stealthScript(['languages']), ctx);
  assert.strictEqual(vm.runInContext('navigator.languages.length > 0 && navigator.webdriver', ctx), true, 'only the selected patch applied');
  assert.throws(() => stealthScript(['nope' as any]), /Unknown stealth patch/);
});

test('stealth option: only cells that are not people are patched; records say which browser ran', async (t) => {
  let driver: Awaited<ReturnType<typeof openBrowserDriver>> = null;
  try {
    driver = await openBrowserDriver({ stealth: true });
  } catch (e) {
    return t.skip(`No browser available: ${(e as Error).message.split('\n')[0]}`);
  }
  if (!driver) return t.skip('Playwright is not installed');
  try {
    const { cells } = buildMatrix({});
    const human = cells.find((c) => c.label.actorType === 'human_browser')!;
    const agent = cells.find((c) => c.label.mode === 'browser_agent')!;
    assert.strictEqual(driver.stealthFor(human), false);
    assert.strictEqual(driver.stealthFor(agent), true);
    assert.match(driver.info.chromium, /^\d+\./);

    const site = new TestSite({ runId: 'rstealth', trackerScript: loadTrackerScript() });
    await site.start();
    try {
      const visit = await driver.visit(site, 'rstealth', agent, 0);
      const cs = visit?.browser_sensor?.payload.clientSignals;
      assert.ok(cs, 'sensor ran');
      assert.strictEqual(cs.webdriver, false, 'the patched browser hides webdriver');
      assert.strictEqual(cs.navigatorConsistency, true);
    } finally {
      await site.stop();
    }
  } finally {
    await driver.close();
  }
});

import { clientHintMetadata } from '../src/drivers/stealth';

test('client hints: brands match the User-Agent version and never name HeadlessChrome', () => {
  const m = clientHintMetadata('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.33 Safari/537.36', 'linux') as any;
  assert.deepStrictEqual(m.brands.map((b: any) => b.brand), ['Not_A Brand', 'Chromium', 'Google Chrome']);
  assert.strictEqual(m.brands[2].version, '131');
  assert.strictEqual(m.fullVersionList[2].version, '131.0.6778.33');
  assert.strictEqual(m.platform, 'Linux');
  assert.strictEqual(m.mobile, false);
  assert.strictEqual((clientHintMetadata('Chrome/131.0.1.2', 'android') as any).mobile, true);
  // The script itself skips the protocol-level patch
  assert.doesNotThrow(() => stealthScript(STEALTH_PATCH_NAMES));
});

import { summarize } from '../src/report';

test('report: patched-browser rows are counted apart from plain driven-browser rows', () => {
  const rec = (variant: 'plain' | 'stealth') => ({
    provenance: 'driven_browser', browser: { variant, chromium: '1', headless: true }, cellId: 'c', label: { mode: 'browser_agent', actorType: 'ai_agent', basis: 'assumed', platform: 'linux' }, predictions: {},
  }) as any;
  const s = summarize([rec('plain'), rec('stealth'), rec('stealth')]);
  assert.deepStrictEqual(s.byProvenance, { driven_browser: 1, 'driven_browser+stealth': 2 });
});

import { buildRecord } from '../src/dataset';

test('record: carries the network basis and the forwarding counts, never an address', () => {
  const visit: any = {
    runId: 'r', cellId: 'c', visitId: 'v', firstSeen: 0,
    forwarding: { forwardedForEntries: 2, signatureHeaders: false },
    middleware: { tier: 'middleware', runId: 'r', cellId: 'c', visitId: 'v', receivedAt: 'x', payload: { userAgent: 'x', path: '/', clientIp: '203.0.113.9', visitorHeaders: {} } },
  };
  const label: any = { vendor: 'v', family: 'f', mode: 'script', platform: 'server', actorType: 'automation_tool', runsJs: false, basis: 'assumed' };
  const rec = buildRecord({ visit, label, provenance: 'real_agent', net: { ipSynthetic: false, network: { networkType: 'unknown', basis: 'invalid_ip' } } });
  assert.strictEqual(rec.network.basis, 'invalid_ip');
  assert.deepStrictEqual(rec.network.forwarding, { forwardedForEntries: 2, signatureHeaders: false });
  assert.ok(!JSON.stringify(rec).includes('203.0.113.9'));
});
