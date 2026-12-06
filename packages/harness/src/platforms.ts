import { ClientPlatform, LinkOpen } from './types';

/**
 * Browser request templates per platform. These describe what current stable browsers
 * send on a top-level navigation. Version numbers are filled in per event.
 */
export interface BrowserTemplate {
  userAgent: string;
  headers: Record<string, string>;
  /** Chromium browsers run the sensor with a `window.chrome` object. */
  chromium: boolean;
  mobile: boolean;
}

const NAV_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8';
const SAFARI_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';

function chromiumHints(brand: string, version: number, platform: string, mobile: boolean): Record<string, string> {
  return {
    'sec-ch-ua': `"${brand}";v="${version}", "Chromium";v="${version}", "Not_A Brand";v="24"`,
    'sec-ch-ua-mobile': mobile ? '?1' : '?0',
    'sec-ch-ua-platform': `"${platform}"`,
  };
}

function navigation(site: 'none' | 'cross-site'): Record<string, string> {
  return {
    'sec-fetch-site': site,
    'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': 'document',
    'sec-fetch-user': '?1',
    'upgrade-insecure-requests': '1',
  };
}

/**
 * Builds the browser template for a platform and the way the page was opened.
 * `crossSite` is true when the visit follows a link from another site or app.
 */
export function browserTemplate(
  platform: ClientPlatform,
  opts: { version: number; linkOpen?: LinkOpen; androidPackage?: string; desktopBrowser?: 'chrome' | 'edge'; crossSite?: boolean; language?: string }
): BrowserTemplate {
  const v = opts.version;
  const linkOpen = opts.linkOpen || 'default_browser';
  const lang = opts.language || 'en-US,en;q=0.9';
  const site = opts.crossSite ? 'cross-site' : 'none';
  const common = { 'accept-language': lang, 'accept-encoding': 'gzip, deflate, br, zstd' };

  if (platform === 'ios') {
    const iosVer = '18_1';
    if (linkOpen === 'ios_webview') {
      // WKWebView: no Version/ and no Safari/ token, no client hints.
      return {
        userAgent: `Mozilla/5.0 (iPhone; CPU iPhone OS ${iosVer} like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148`,
        headers: { accept: SAFARI_ACCEPT, ...common, 'accept-encoding': 'gzip, deflate, br', ...navigation(site) },
        chromium: false,
        mobile: true,
      };
    }
    return {
      userAgent: `Mozilla/5.0 (iPhone; CPU iPhone OS ${iosVer} like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1`,
      headers: { accept: SAFARI_ACCEPT, ...common, 'accept-encoding': 'gzip, deflate, br', ...navigation(site) },
      chromium: false,
      mobile: true,
    };
  }

  if (platform === 'android') {
    if (linkOpen === 'android_webview') {
      const headers: Record<string, string> = {
        accept: NAV_ACCEPT,
        ...common,
        ...chromiumHints('Android WebView', v, 'Android', true),
        ...navigation(site),
      };
      // Older WebView versions send the app package in X-Requested-With; newer ones can
      // be configured not to. The harness sends it when a package is known.
      if (opts.androidPackage) headers['x-requested-with'] = opts.androidPackage;
      return {
        userAgent: `Mozilla/5.0 (Linux; Android 10; K; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/${v}.0.0.0 Mobile Safari/537.36`,
        headers,
        chromium: true,
        mobile: true,
      };
    }
    return {
      userAgent: `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Mobile Safari/537.36`,
      headers: { accept: NAV_ACCEPT, ...common, ...chromiumHints('Google Chrome', v, 'Android', true), ...navigation(site) },
      chromium: true,
      mobile: true,
    };
  }

  const osToken =
    platform === 'windows'
      ? 'Windows NT 10.0; Win64; x64'
      : platform === 'macos'
        ? 'Macintosh; Intel Mac OS X 10_15_7'
        : 'X11; Linux x86_64';
  const hintPlatform = platform === 'windows' ? 'Windows' : platform === 'macos' ? 'macOS' : 'Linux';
  const edge = opts.desktopBrowser === 'edge';
  return {
    userAgent: `Mozilla/5.0 (${osToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36${edge ? ` Edg/${v}.0.0.0` : ''}`,
    headers: { accept: NAV_ACCEPT, ...common, ...chromiumHints(edge ? 'Microsoft Edge' : 'Google Chrome', v, hintPlatform, false), ...navigation(site) },
    chromium: true,
    mobile: false,
  };
}

/** Viewport sizes the simulated sensor reports, per platform. */
export const VIEWPORTS: Record<ClientPlatform, { width: number; height: number }> = {
  android: { width: 412, height: 915 },
  ios: { width: 393, height: 852 },
  windows: { width: 1536, height: 864 },
  macos: { width: 1440, height: 900 },
  linux: { width: 1920, height: 1080 },
};
