/**
 * Patches a stealth kit applies to a headless Chromium before the page's own scripts run.
 * The script is injected with `context.addInitScript`. No stealth package is used: each
 * patch follows the public technique and targets one signal the browser sensor reads
 * (apps/dashboard/public/trafficpulse.js, DEC-021).
 *
 * - webdriver: `navigator.webdriver` read as false (sensor field `webdriver`).
 * - chrome_object: a `window.chrome` object (sensor field `hasChromeObject`).
 * - plugins: a non-empty `navigator.plugins` (sensor field `hasPlugins`).
 * - languages: a non-empty `navigator.languages` (sensor field `languagesPresent`).
 * - window_metrics: non-zero `outerWidth` and `outerHeight` (sensor field `windowConsistency`).
 * - webgl_renderer: a consumer GPU name instead of SwiftShader (sensor field `webglRenderer`).
 * - client_hints: the `Sec-CH-UA` brands and platform sent with each request, set through the browser protocol
 *   (`Emulation.setUserAgentOverride`) as stealth kits do. Headless Chromium sends a `HeadlessChrome` brand
 *   that no page script can change. This patch is applied by the driver, not by the init script.
 * - native_tostring: patched getters report `[native code]` through `Function.prototype.toString`,
 *   so the sensor's "navigator looks unmodified" check cannot find them. Real kits do this too;
 *   without it the patched browser would be easier to catch than a real one.
 *
 * Every patch is installed on the prototype, as kits do, not on the `navigator` instance
 * (an own property fails the sensor's check, DEC-021).
 */
export const STEALTH_PATCH_NAMES = ['webdriver', 'chrome_object', 'plugins', 'languages', 'window_metrics', 'webgl_renderer', 'client_hints', 'native_tostring'] as const;
export type StealthPatch = (typeof STEALTH_PATCH_NAMES)[number];

type ScriptPatch = Exclude<StealthPatch, 'native_tostring' | 'client_hints'>;

const PATCHES: Record<ScriptPatch, string> = {
  webdriver: `
    patchGetter(Navigator.prototype, 'webdriver', function () { return false; });`,
  chrome_object: `
    if (!window.chrome) {
      Object.defineProperty(window, 'chrome', { value: { runtime: {}, app: { isInstalled: false } }, configurable: true, writable: true, enumerable: true });
    }`,
  plugins: `
    patchGetter(Navigator.prototype, 'plugins', function () {
      var list = [{ name: 'PDF Viewer' }, { name: 'Chrome PDF Viewer' }, { name: 'Chromium PDF Viewer' }];
      list.item = function (i) { return list[i] || null; };
      list.namedItem = function (n) { for (var i = 0; i < list.length; i++) if (list[i].name === n) return list[i]; return null; };
      return list;
    });`,
  languages: `
    patchGetter(Navigator.prototype, 'languages', function () { return Object.freeze(['en-US', 'en']); });`,
  window_metrics: `
    patchGetter(window, 'outerWidth', function () { return window.innerWidth; });
    patchGetter(window, 'outerHeight', function () { return window.innerHeight + 85; });`,
  webgl_renderer: `
    [window.WebGLRenderingContext, window.WebGL2RenderingContext].forEach(function (ctor) {
      if (!ctor) return;
      var original = ctor.prototype.getParameter;
      var patched = function (p) {
        if (p === 0x9246) return 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 Direct3D11 vs_5_0 ps_5_0, D3D11)';
        if (p === 0x9245) return 'Google Inc. (NVIDIA)';
        return original.call(this, p);
      };
      ctor.prototype.getParameter = patched;
      natives.set(patched, original);
    });`,
};

/** The init script: one block per selected patch, in a function scope so nothing leaks to the page. */
export function stealthScript(names: readonly StealthPatch[] = STEALTH_PATCH_NAMES): string {
  const unknown = names.filter((n) => !(STEALTH_PATCH_NAMES as readonly string[]).includes(n));
  if (unknown.length) throw new Error(`Unknown stealth patch: ${unknown.join(', ')}`);
  const coverUp = names.includes('native_tostring');
  const body = (names.filter((n): n is ScriptPatch => n in PATCHES)).map((n) => PATCHES[n]).join('\n');
  return `(function () {
  'use strict';
  var natives = new WeakMap();
  ${coverUp ? `var nativeToString = Function.prototype.toString;
  var toStringPatch = function () {
    var target = natives.has(this) ? natives.get(this) : this;
    if (this === toStringPatch) return 'function toString() { [native code] }';
    return nativeToString.call(target);
  };
  Function.prototype.toString = toStringPatch;
  natives.set(toStringPatch, nativeToString);` : ''}
  function patchGetter(target, name, fn) {
    var current = Object.getOwnPropertyDescriptor(target, name);
    var getter = function () { return fn.call(this); };
    Object.defineProperty(getter, 'name', { value: 'get ' + name });
    Object.defineProperty(target, name, { get: getter, set: undefined, enumerable: current ? current.enumerable : true, configurable: true });
    if (current && current.get) natives.set(getter, current.get);
    else natives.set(getter, Object.getOwnPropertyDescriptor(Navigator.prototype, 'userAgent').get);
  }
${body}
})();`;
}

const PLATFORM_HINT: Record<string, string> = { android: 'Android', ios: 'iOS', windows: 'Windows', macos: 'macOS', linux: 'Linux' };

/**
 * `userAgentMetadata` for `Emulation.setUserAgentOverride`: brands that match the User-Agent's Chrome
 * version (no `HeadlessChrome`), and the platform the cell claims.
 */
export function clientHintMetadata(userAgent: string, platform: string): Record<string, unknown> {
  const m = /Chrome\/(\d+)\.(\d+\.\d+\.\d+)/.exec(userAgent);
  const major = m ? m[1] : '131';
  const full = m ? `${m[1]}.${m[2]}` : '131.0.0.0';
  const mobile = platform === 'android' || platform === 'ios';
  return {
    brands: [{ brand: 'Not_A Brand', version: '24' }, { brand: 'Chromium', version: major }, { brand: 'Google Chrome', version: major }],
    fullVersionList: [{ brand: 'Not_A Brand', version: '24.0.0.0' }, { brand: 'Chromium', version: full }, { brand: 'Google Chrome', version: full }],
    platform: PLATFORM_HINT[platform] || 'Linux',
    platformVersion: platform === 'windows' ? '10.0.0' : platform === 'android' ? '14.0.0' : '',
    architecture: mobile ? '' : 'x86',
    model: '',
    mobile,
  };
}
