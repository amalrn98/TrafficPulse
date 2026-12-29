import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { TrafficPulseTracker } from '../src/index';

test('Tracker - Instantiates safely in non-browser / SSR environment', () => {
  const tracker = new TrafficPulseTracker({ siteId: 'site_ssr_01', autoTrack: false });
  assert.ok(tracker);
  assert.strictEqual(tracker.isOptedOut(), true); // window is undefined in standard Node.js
});

test('Tracker - Collects structured telemetry payload with idempotency key', () => {
  // Mock minimal window/document environment
  const mockStorage: Record<string, string> = {};
  (global as any).window = {
    navigator: { userAgent: 'Mozilla/5.0 TestBrowser/1.0', webdriver: false },
    screen: { width: 1920, height: 1080, colorDepth: 24 },
    innerWidth: 1200,
    innerHeight: 800,
    addEventListener: () => {},
    removeEventListener: () => {},
    localStorage: {
      getItem: (k: string) => mockStorage[k] || null,
      setItem: (k: string, v: string) => { mockStorage[k] = v; },
      removeItem: (k: string) => { delete mockStorage[k]; },
    },
  };
  (global as any).document = {
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  (global as any).location = { pathname: '/pricing' };

  try {
    const tracker = new TrafficPulseTracker({
      siteId: 'site_client_01',
      autoTrack: false,
      respectDnt: false,
    });

    const payload = tracker.collectSignals();

    assert.strictEqual(payload.siteId, 'site_client_01');
    assert.strictEqual(payload.path, '/pricing');
    assert.strictEqual(payload.method, 'GET');
    assert.ok(payload.idempotencyKey.startsWith('tp_'));
    assert.ok(payload.timestamp);
    assert.strictEqual(payload.clientSignals.webdriver, false);
    assert.strictEqual(payload.clientSignals.screenConsistency, true);
    assert.strictEqual(payload.clientSignals.viewportWidth, 1200);

    // Test Do Not Track / Opt-out
    tracker.optOut();
    assert.strictEqual(mockStorage['trafficpulse_opt_out'], '1');
    assert.strictEqual(tracker.isOptedOut(), true);

    tracker.optIn();
    assert.strictEqual(mockStorage['trafficpulse_opt_out'], undefined);
    assert.strictEqual(tracker.isOptedOut(), false);

    // Clean teardown
    tracker.teardown();
  } finally {
    delete (global as any).window;
    delete (global as any).document;
    delete (global as any).location;
  }
});

test('Tracker - Behavioral signals are NOT collected by default (opt-in required)', () => {
  const tracker = new TrafficPulseTracker({ siteId: 'test-site', autoTrack: false });
  const signals = tracker.collectSignals();
  assert.strictEqual(signals.clientSignals.mouseEntropy, undefined, 'mouseEntropy should not be collected by default');
  assert.strictEqual(signals.clientSignals.scrollEntropy, undefined, 'scrollEntropy should not be collected by default');
  assert.strictEqual(signals.clientSignals.webglRenderer, undefined, 'webglRenderer should not be collected by default');
  tracker.teardown();
});

test('Tracker - Environment checks are booleans and sent by default; pointer checks need behavior', () => {
  const tracker = new TrafficPulseTracker({ siteId: 'test-site', autoTrack: false });
  const cs = tracker.collectSignals().clientSignals;
  assert.strictEqual(typeof cs.navigatorConsistency, 'boolean');
  assert.strictEqual(typeof cs.languagesPresent, 'boolean');
  assert.strictEqual(typeof cs.windowConsistency, 'boolean');
  assert.ok(cs.jsTimingMs === undefined || cs.jsTimingMs >= 0);
  assert.strictEqual(cs.pointerStraightness, undefined, 'pointer shape needs behavior');
  assert.strictEqual(cs.pointerSpeedCv, undefined, 'pointer shape needs behavior');
  assert.strictEqual(cs.clickWithoutPointer, undefined, 'click check needs behavior');
  tracker.teardown();
});

test('Tracker - Behavioral signals are collected when enableBehavior=true', () => {
  const tracker = new TrafficPulseTracker({ siteId: 'test-site', enableBehavior: true, autoTrack: false });
  const signals = tracker.collectSignals();
  assert.ok(signals.clientSignals.mouseEntropy !== undefined, 'mouseEntropy should be defined when enableBehavior=true');
  tracker.teardown();
});

test('Tracker - Legacy disableBiometrics=false alias enables behavioral signals', () => {
  const tracker = new TrafficPulseTracker({ siteId: 'test-site', disableBiometrics: false, autoTrack: false });
  const signals = tracker.collectSignals();
  assert.ok(signals.clientSignals.mouseEntropy !== undefined, 'legacy disableBiometrics=false should enable biometrics');
  tracker.teardown();
});

test('Tracker - Honors Global Privacy Control (GPC) opt-out', () => {
  (global as any).window = {
    navigator: { userAgent: 'Mozilla/5.0 TestBrowser/1.0', globalPrivacyControl: true },
    screen: { width: 1920, height: 1080, colorDepth: 24 },
    addEventListener: () => {},
    removeEventListener: () => {},
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  };
  (global as any).document = { addEventListener: () => {}, removeEventListener: () => {} };

  try {
    const tracker = new TrafficPulseTracker({ siteId: 'site_gpc_01', autoTrack: false, respectDnt: true });
    assert.strictEqual(tracker.isOptedOut(), true, 'Tracker must be opted out when globalPrivacyControl is true');
    tracker.flush(); // verify no exception
    tracker.teardown();
  } finally {
    delete (global as any).window;
    delete (global as any).document;
  }
});


test('Tracker teardown does not clobber another tracker\'s pushState wrapper', () => {
  const original = () => {};
  (globalThis as any).history = { pushState: original };
  const mk = () => {
    const t: any = Object.create((TrafficPulseTracker as any).prototype);
    t.isDestroyed = false;
    t.listeners = [];
    t.handleSpaNavigation = () => {};
    return t;
  };
  const a = mk();
  const b = mk();
  // Simulate a.init then b.init wrapping on top of a
  for (const t of [a, b]) {
    const orig = (globalThis as any).history.pushState;
    t.origPushState = orig;
    const w = (...args: any[]) => orig.apply((globalThis as any).history, args);
    t.wrappedPushState = w;
    (globalThis as any).history.pushState = w;
  }
  const bWrapper = (globalThis as any).history.pushState;
  // Tearing down A (not the outermost wrapper) must leave B's wrapper in place
  (TrafficPulseTracker as any).prototype.teardown.call(a);
  assert.strictEqual((globalThis as any).history.pushState, bWrapper);
  // Tearing down B (outermost) restores A's wrapper, not a stale reference to the original
  (TrafficPulseTracker as any).prototype.teardown.call(b);
  assert.notStrictEqual((globalThis as any).history.pushState, bWrapper);
  delete (globalThis as any).history;
});

test('Tracker - Sends the visitor referrer and utm_source, not the beacon page', () => {
  (global as any).document = { referrer: 'https://chatgpt.com/', addEventListener: () => {}, removeEventListener: () => {} };
  (global as any).location = { pathname: '/pricing', search: '?utm_source=chatgpt.com&x=1' };
  try {
    assert.strictEqual(TrafficPulseTracker.readReferrer(), 'https://chatgpt.com/');
    assert.strictEqual(TrafficPulseTracker.readUtmSource(), 'chatgpt.com');
    (global as any).document = { referrer: '' };
    (global as any).location = { pathname: '/', search: '' };
    assert.strictEqual(TrafficPulseTracker.readReferrer(), undefined);
    assert.strictEqual(TrafficPulseTracker.readUtmSource(), undefined);
  } finally {
    delete (global as any).document;
    delete (global as any).location;
  }
});

test('Tracker - teardown removes capture listeners, and the click check runs in the capture phase', () => {
  const attached: Array<{ type: string; handler: unknown; capture: boolean }> = [];
  const captureOf = (o: unknown) => (typeof o === 'boolean' ? o : !!(o as any)?.capture);
  const target = {
    addEventListener: (type: string, handler: unknown, o?: unknown) => { attached.push({ type, handler, capture: captureOf(o) }); },
    removeEventListener: (type: string, handler: unknown, o?: unknown) => {
      const i = attached.findIndex((a) => a.type === type && a.handler === handler && a.capture === captureOf(o));
      if (i >= 0) attached.splice(i, 1);
    },
  };
  (global as any).window = { ...target, navigator: { userAgent: 'Mozilla/5.0 TestBrowser/1.0' }, localStorage: { getItem: () => null } };
  (global as any).document = { addEventListener: () => {}, removeEventListener: () => {} };
  try {
    const tracker = new TrafficPulseTracker({ siteId: 'site_capture_01', autoTrack: false, respectDnt: false, enableBehavior: true });
    assert.ok(attached.some((a) => a.type === 'pointermove' && a.capture));
    assert.ok(attached.some((a) => a.type === 'click' && a.capture));
    tracker.teardown();
    assert.deepStrictEqual(attached, []);
  } finally {
    delete (global as any).window;
    delete (global as any).document;
  }
});

test('Tracker - built public/trafficpulse.js matches tracker bundle size budget', () => {
  const pubPath = resolve(__dirname, '../../../../apps/dashboard/public/trafficpulse.js');
  assert.ok(existsSync(pubPath), 'apps/dashboard/public/trafficpulse.js must exist');
  const raw = readFileSync(pubPath);
  const gz = gzipSync(raw);
  assert.ok(raw.length > 1000, 'built sensor script must not be empty');
  assert.ok(gz.length <= 5120, `gzipped sensor script (${gz.length} bytes) exceeds 5 KB ceiling`);
  assert.ok(raw.toString('utf8').includes('TrafficPulse'), 'built sensor script should come from tracker source');
});
