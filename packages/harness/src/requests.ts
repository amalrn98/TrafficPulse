import http from 'node:http';
import { VIEWPORTS } from './platforms';
import { HarnessCell, ClientPlatform } from './types';

/**
 * Small, seeded variation per event, so repeated events of one cell are not identical
 * rows (browser version and language change the way they do across real visitors).
 */
export function varyCell(cell: HarnessCell, sequence: number): { userAgent: string; headers: Record<string, string> } {
  const bump = sequence % 3; // 131, 130, 129
  const languages = ['en-US,en;q=0.9', 'en-GB,en;q=0.9', 'de-DE,de;q=0.9,en;q=0.8', 'fr-FR,fr;q=0.9,en;q=0.8'];
  const swapVersion = (s: string) => s.replace(/\b131\b/g, String(131 - bump));
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(cell.headers)) headers[k] = swapVersion(v);
  if (headers['accept-language']) headers['accept-language'] = languages[sequence % languages.length];
  return { userAgent: swapVersion(cell.userAgent), headers };
}

/** Builds the page URL a cell's request goes to, with utm_source when the cell has one. */
export function cellUrl(origin: string, path: string, cell: HarnessCell): string {
  const u = new URL(path, origin);
  if (cell.utmSource) u.searchParams.set('utm_source', cell.utmSource);
  return u.toString();
}

/**
 * Sends one request with exactly the given headers. node:http adds only Host and
 * Connection, unlike fetch(), which would add its own Accept, Sec-Fetch-Mode and
 * Accept-Encoding headers and change what the middleware sees.
 */
export function rawGet(url: string, userAgent: string, headers: Record<string, string>, referrer?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const h: Record<string, string> = { ...headers };
    if (userAgent) h['user-agent'] = userAgent;
    if (referrer) h['referer'] = referrer;
    const req = http.request(url, { method: 'GET', headers: h }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode || 0));
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('timeout')));
    req.end();
  });
}

/** Headers a browser sends with the sensor's beacon (same origin, no navigation fields). */
export function beaconHeaders(navHeaders: Record<string, string>): Record<string, string> {
  const h: Record<string, string> = { ...navHeaders, accept: '*/*', 'content-type': 'application/json' };
  delete h['sec-fetch-user'];
  delete h['upgrade-insecure-requests'];
  if (h['sec-fetch-mode']) {
    h['sec-fetch-site'] = 'same-origin';
    h['sec-fetch-mode'] = 'no-cors';
    h['sec-fetch-dest'] = 'empty';
  }
  return h;
}

/** Posts a JSON payload with exactly the given headers. */
export function rawPost(url: string, userAgent: string, headers: Record<string, string>, body: unknown): Promise<number> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const h: Record<string, string> = { ...headers, 'content-length': String(Buffer.byteLength(data)) };
    if (userAgent) h['user-agent'] = userAgent;
    const req = http.request(url, { method: 'POST', headers: h }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode || 0));
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('timeout')));
    req.end(data);
  });
}

/**
 * The browser-sensor payload a cell would send, built from its sensor profile. Used by
 * the simulated driver; the browser driver runs the real sensor instead.
 */
export function simulatedSensorPayload(cell: HarnessCell, path: string, userAgent: string, sequence: number): Record<string, any> {
  const s = cell.sensor!;
  const platform = cell.label.platform as ClientPlatform;
  const vp = VIEWPORTS[platform] || VIEWPORTS.linux;
  const chromium = /Chrome\//.test(userAgent);
  const mobile = platform === 'android' || platform === 'ios';
  return {
    siteId: 'harness-site',
    idempotencyKey: `sim_${sequence}_${cell.id}`,
    path,
    method: 'GET',
    userAgent,
    referer: cell.referrer,
    utmSource: cell.utmSource,
    timestamp: new Date().toISOString(),
    clientSignals: {
      webdriver: s.webdriver,
      hasChromeObject: chromium,
      hasPlugins: !mobile && !s.webdriver,
      screenConsistency: true,
      ...behaviorFields(s, mobile, sequence),
      viewportWidth: vp.width,
      viewportHeight: vp.height,
    },
  };
}

/**
 * The sensor fields that depend on the site's behavior setting. With behavior off the tracker
 * sends no renderer, mouse or scroll entropy and counts no interaction, and the dwell time
 * has no relation to who the visitor is, so it follows one shared pattern here.
 */
function behaviorFields(s: NonNullable<HarnessCell['sensor']>, mobile: boolean, sequence: number): Record<string, number | string | undefined> {
  if (s.behavior === false) {
    return { interactionCount: 0, dwellTimeMs: 2000 + (sequence % 13) * 900 };
  }
  const renderer = s.softwareRenderer
    ? 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)'
    : mobile
      ? 'Apple GPU'
      : 'ANGLE (Intel, Intel(R) UHD Graphics 620, OpenGL 4.6)';
  if (s.scripted) {
    return { webglRenderer: renderer, mouseEntropy: 1.2 + (sequence % 3) / 10, scrollEntropy: 1, interactionCount: 5 + (sequence % 3), dwellTimeMs: 3000 + (sequence % 5) * 400 };
  }
  return {
    webglRenderer: renderer,
    mouseEntropy: s.humanInteraction ? 1.6 + (sequence % 5) / 10 : 0,
    scrollEntropy: s.humanInteraction ? 1 : 0,
    interactionCount: s.humanInteraction ? 6 + (sequence % 7) : 0,
    dwellTimeMs: s.humanInteraction ? 8000 + (sequence % 11) * 900 : 2100,
  };
}
