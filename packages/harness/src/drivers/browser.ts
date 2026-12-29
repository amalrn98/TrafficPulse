import { TestSite, VisitObservations, harnessPath, newVisitId } from '../site';
import { cellUrl, varyCell } from '../requests';
import { VIEWPORTS } from '../platforms';
import { ClientPlatform, HarnessCell } from '../types';
import { STEALTH_PATCH_NAMES, StealthPatch, clientHintMetadata, stealthScript } from './stealth';

/**
 * Drives a real Chromium (Playwright) with a cell's profile, so the real sensor script
 * runs and the middleware sees the headers Chromium really sends. Playwright is an
 * optional dependency: when it is not installed, openBrowserDriver() returns null.
 *
 * Only the User-Agent, language, referrer and X-Requested-With come from the profile.
 * Client hints and fetch metadata are whatever Chromium sends for that User-Agent,
 * which is also what a real agent that only overrides its User-Agent would send.
 */
export interface BrowserInfo {
  /** Chromium version string, for example 131.0.6778.33. */
  chromium: string;
  headless: boolean;
}

export interface BrowserDriver {
  info: BrowserInfo;
  /** Patches applied to cells it patches. */
  patches: readonly StealthPatch[];
  /** True when this driver patches the browser for this cell (stealth option, cells that are not people). */
  stealthFor(cell: HarnessCell): boolean;
  visit(site: TestSite, runId: string, cell: HarnessCell, sequence: number): Promise<VisitObservations | undefined>;
  close(): Promise<void>;
}

export async function openBrowserDriver(opts: { stealth?: boolean; stealthPatches?: readonly StealthPatch[] } = {}): Promise<BrowserDriver | null> {
  let pw: any;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    pw = require('playwright');
  } catch {
    return null;
  }
  const executablePath = process.env.HARNESS_CHROMIUM_PATH || undefined;
  const browser = await pw.chromium.launch({ executablePath });
  const info: BrowserInfo = { chromium: String(browser.version()), headless: true };
  // A person does not patch their browser, so cells labelled human never get the patches.
  const patches = opts.stealthPatches || STEALTH_PATCH_NAMES;
  const stealthFor = (cell: HarnessCell) => !!opts.stealth && cell.label.actorType !== 'human_browser';

  return {
    info,
    patches,
    stealthFor,
    async visit(site, runId, cell, sequence) {
      const visitId = newVisitId();
      const path = harnessPath(runId, cell.id, visitId);
      const { userAgent, headers } = varyCell(cell, sequence);
      const platform = cell.label.platform as ClientPlatform;
      const mobile = platform === 'android' || platform === 'ios';
      const extra: Record<string, string> = {};
      if (headers['x-requested-with']) extra['x-requested-with'] = headers['x-requested-with'];
      const context = await browser.newContext({
        userAgent,
        locale: (headers['accept-language'] || 'en-US').split(',')[0],
        viewport: VIEWPORTS[platform] || VIEWPORTS.linux,
        isMobile: mobile,
        hasTouch: mobile,
        extraHTTPHeaders: extra,
      });
      try {
        const stealth = stealthFor(cell);
        if (stealth) await context.addInitScript(stealthScript(patches));
        const page = await context.newPage();
        if (stealth && patches.includes('client_hints')) {
          const cdp = await context.newCDPSession(page);
          await cdp.send('Emulation.setUserAgentOverride', { userAgent, userAgentMetadata: clientHintMetadata(userAgent, platform), acceptLanguage: headers['accept-language'] });
        }
        await page.goto(cellUrl(site.origin, path, cell), { referer: cell.referrer, waitUntil: 'load' });
        if (cell.sensor?.scripted) {
          // A real straight-line pointer script through the browser, so the sensor measures it.
          await page.mouse.move(40, 60);
          await page.mouse.move(400, 300, { steps: 12 });
          await page.mouse.move(120, 500, { steps: 12 });
        }
        // The sensor sends its beacon about 2 s after load.
        await site.waitFor(cell.id, visitId, ['middleware', 'browser_sensor'], 6000);
      } finally {
        await context.close();
      }
      return site.visits.get(`${cell.id}/${visitId}`);
    },
    async close() {
      await browser.close();
    },
  };
}
