import { KnownFacts, getDefaultKnownFacts } from './facts/known-facts';
import { ANDROID_PACKAGE_RE } from './facts/parse';
import { readHeader } from './headers';

/**
 * Client environment: the OS, browser and in-app status of a request, kept apart from
 * the actor label. A person and an agent can use the same environment, so these fields
 * describe the client, not who drives it. They are used for consistency checks (the
 * User-Agent against client hints) and for dashboard breakdowns.
 */

export type ClientOs = 'android' | 'ios' | 'windows' | 'macos' | 'linux' | 'chromeos' | 'unknown';
export type ClientBrowser =
  | 'chrome'
  | 'edge'
  | 'firefox'
  | 'safari'
  | 'samsung'
  | 'opera'
  | 'android_webview'
  | 'ios_webview'
  | 'other'
  | 'unknown';

/**
 * What showed the request came from an in-app browser.
 * - x_requested_with: Android WebView sent the app's package name
 * - ua_token: the app added its own token to the User-Agent (FBAV/, Instagram, ...)
 * - webview_ua: the User-Agent has the shape of a WebView (`; wv)` on Android, no
 *   `Safari/` token on iOS) but names no app
 */
export type InAppBasis = 'x_requested_with' | 'ua_token' | 'webview_ua';

/** A disagreement between the User-Agent and the client hints. */
export type EnvironmentMismatch = 'platform' | 'mobile' | 'version' | 'headless_brand';

export interface ClientEnvironment {
  os: ClientOs;
  /** OS version from the User-Agent, e.g. "18.1" or "10". Reduced User-Agents freeze it. */
  osVersion?: string;
  browser: ClientBrowser;
  /** Browser major version from the User-Agent. */
  browserVersion?: string;
  /** Phone-class device according to the User-Agent. */
  mobile?: boolean;
  inApp: boolean;
  /** App name, when the app is known. */
  app?: string;
  /** Android package from X-Requested-With, when sent. */
  appPackage?: string;
  inAppBasis?: InAppBasis;
  /** OS according to sec-ch-ua-platform. */
  hintOs?: ClientOs;
  /** Mobile according to sec-ch-ua-mobile. */
  hintMobile?: boolean;
  /** Brands listed in sec-ch-ua, e.g. ["Google Chrome", "Chromium"]. */
  hintBrands?: string[];
  mismatches: EnvironmentMismatch[];
}

export function osFromUserAgent(ua: string): { os: ClientOs; version?: string } {
  let m: RegExpExecArray | null;
  if ((m = /Windows NT (\d+\.\d+)/.exec(ua))) return { os: 'windows', version: m[1] };
  if ((m = /Android (\d+(?:\.\d+)?)/.exec(ua)) || /Android/.test(ua)) return { os: 'android', version: m?.[1] };
  if (/iPhone|iPad|iPod/.test(ua)) {
    // "CPU iPhone OS 18_1 like Mac OS X" or, on iPad, "CPU OS 17_0 like Mac OS X"
    m = /CPU (?:iPhone )?OS (\d+)_(\d+)/.exec(ua);
    return m ? { os: 'ios', version: `${m[1]}.${m[2]}` } : { os: 'ios' };
  }
  if ((m = /Mac OS X (\d+)[._](\d+)/.exec(ua))) return { os: 'macos', version: `${m[1]}.${m[2]}` };
  if (/Macintosh/.test(ua)) return { os: 'macos' };
  if (/CrOS/.test(ua)) return { os: 'chromeos' };
  if (/Linux|X11/.test(ua)) return { os: 'linux' };
  return { os: 'unknown' };
}

export function osFromPlatformHint(value: string): ClientOs | undefined {
  const v = value.replace(/"/g, '').trim().toLowerCase();
  if (!v) return undefined;
  if (v === 'windows') return 'windows';
  if (v === 'macos') return 'macos';
  if (v === 'android') return 'android';
  if (v === 'ios') return 'ios';
  if (v === 'chrome os' || v === 'chromeos') return 'chromeos';
  if (v === 'linux') return 'linux';
  return 'unknown';
}

function browserFromUserAgent(ua: string, os: ClientOs): { browser: ClientBrowser; version?: string } {
  const v = (re: RegExp) => re.exec(ua)?.[1];
  if (os === 'ios') {
    if (/CriOS\//.test(ua)) return { browser: 'chrome', version: v(/CriOS\/(\d+)/) };
    if (/FxiOS\//.test(ua)) return { browser: 'firefox', version: v(/FxiOS\/(\d+)/) };
    if (/EdgiOS\//.test(ua)) return { browser: 'edge', version: v(/EdgiOS\/(\d+)/) };
    if (/Safari\//.test(ua) && /Version\//.test(ua)) return { browser: 'safari', version: v(/Version\/(\d+)/) };
    if (/AppleWebKit\//.test(ua)) return { browser: 'ios_webview' };
    return { browser: 'other' };
  }
  if (os === 'android' && /; wv\)/.test(ua)) return { browser: 'android_webview', version: v(/Chrome\/(\d+)/) };
  if (/Edg(?:A)?\//.test(ua)) return { browser: 'edge', version: v(/Edg(?:A)?\/(\d+)/) };
  if (/OPR\//.test(ua)) return { browser: 'opera', version: v(/OPR\/(\d+)/) };
  if (/SamsungBrowser\//.test(ua)) return { browser: 'samsung', version: v(/SamsungBrowser\/(\d+)/) };
  if (/Firefox\//.test(ua)) return { browser: 'firefox', version: v(/Firefox\/(\d+)/) };
  if (/(?:Chrome|Chromium)\//.test(ua)) return { browser: 'chrome', version: v(/(?:Chrome|Chromium)\/(\d+)/) };
  if (/Safari\//.test(ua) && /Version\//.test(ua)) return { browser: 'safari', version: v(/Version\/(\d+)/) };
  return { browser: ua.startsWith('Mozilla/') ? 'other' : 'unknown' };
}

/** Parses sec-ch-ua: `"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"` */
export function parseBrandHint(value: string): Array<{ brand: string; version: string }> {
  const out: Array<{ brand: string; version: string }> = [];
  const re = /"([^"]{1,64})"\s*;\s*v\s*=\s*"([^"]{0,32})"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(value)) && out.length < 10) out.push({ brand: m[1], version: m[2] });
  return out;
}

/** Brands that carry the real engine version (the GREASE "Not A Brand" entry does not). */
const ENGINE_BRANDS = ['Google Chrome', 'Android WebView', 'HeadlessChrome'];

/** Android package name from X-Requested-With. XMLHttpRequest and other values are ignored. */
export function appPackageFrom(value: string): string | undefined {
  const v = value.trim().toLowerCase();
  return v && v.length <= 200 && ANDROID_PACKAGE_RE.test(v) ? v : undefined;
}

/**
 * Describes the client environment of a request from its User-Agent and headers.
 * Pure: no I/O.
 */
export function describeClientEnvironment(
  userAgent: string,
  headers: Record<string, string | string[] | undefined> | undefined,
  facts: KnownFacts = getDefaultKnownFacts()
): ClientEnvironment {
  const ua = userAgent || '';
  const { os, version: osVersion } = osFromUserAgent(ua);
  const { browser, version: browserVersion } = browserFromUserAgent(ua, os);
  const mobile = os === 'unknown' && browser === 'unknown' ? undefined : /Mobi|iPhone|iPod/.test(ua);

  const env: ClientEnvironment = { os, osVersion, browser, browserVersion, mobile, inApp: false, mismatches: [] };

  // --- In-app browser ---
  const pkg = appPackageFrom(readHeader(headers, 'x-requested-with'));
  const pkgFact = facts.inAppForPackage(pkg);
  const tokenFact = facts.inAppForUserAgent(ua);
  const webview = browser === 'android_webview' || browser === 'ios_webview';
  if (pkg && (pkgFact || webview)) {
    env.inApp = true;
    env.appPackage = pkg;
    env.app = pkgFact?.app;
    env.inAppBasis = 'x_requested_with';
  }
  if (tokenFact && !env.app) {
    env.inApp = true;
    env.app = tokenFact.app;
    env.inAppBasis = env.inAppBasis || 'ua_token';
  }
  if (webview && !env.inApp) {
    env.inApp = true;
    env.inAppBasis = 'webview_ua';
  }

  // --- Client hints and consistency ---
  const platformHint = readHeader(headers, 'sec-ch-ua-platform');
  const mobileHint = readHeader(headers, 'sec-ch-ua-mobile').trim();
  const brandHint = readHeader(headers, 'sec-ch-ua');
  if (platformHint) env.hintOs = osFromPlatformHint(platformHint);
  if (mobileHint === '?1' || mobileHint === '?0') env.hintMobile = mobileHint === '?1';
  const brands = brandHint ? parseBrandHint(brandHint) : [];
  if (brands.length) env.hintBrands = brands.map((b) => b.brand);

  if (env.hintOs && env.hintOs !== 'unknown' && os !== 'unknown' && env.hintOs !== os && !isAndroidLinuxPair(env.hintOs, os)) {
    env.mismatches.push('platform');
  }
  // Android tablets and "desktop site" mode send desktop User-Agents with ?0, so only a
  // phone User-Agent with ?0, or a desktop OS with ?1, counts.
  if (env.hintMobile !== undefined && mobile !== undefined) {
    const phoneUa = mobile === true;
    const desktopOs = os === 'windows' || os === 'macos' || os === 'chromeos';
    if ((phoneUa && env.hintMobile === false) || (desktopOs && env.hintMobile === true)) env.mismatches.push('mobile');
  }
  // Compare the Chromium engine version, which every Chromium User-Agent carries in
  // Chrome/NN (Edge, Opera and Samsung add their own version next to it).
  const uaEngine = /(?:HeadlessChrome|Chrome)\/(\d+)/.exec(ua)?.[1];
  const engine = brands.find((b) => b.brand === 'Chromium') || brands.find((b) => ENGINE_BRANDS.includes(b.brand));
  if (engine && uaEngine && /^\d+$/.test(engine.version) && engine.version !== uaEngine) {
    env.mismatches.push('version');
  }
  if (brands.some((b) => /headless/i.test(b.brand))) env.mismatches.push('headless_brand');

  return env;
}

/** Android browsers may report "Linux" in one place and "Android" in the other (desktop-site mode). */
function isAndroidLinuxPair(a: ClientOs, b: ClientOs): boolean {
  return (a === 'android' && b === 'linux') || (a === 'linux' && b === 'android');
}
