import { browserTemplate } from './platforms';
import { CONTROLS, SENSOR, VENDORS } from './vendors';
import {
  AI_MODES,
  CLIENT_PLATFORMS,
  ClientPlatform,
  HarnessCell,
  LinkClickProfile,
  LinkOpen,
  MatrixGap,
  ModeProfile,
  TrafficMode,
  VendorProfile,
} from './types';

/** Browser major version used in cell templates. Events vary it slightly (see requests.ts). */
export const BASE_BROWSER_VERSION = 131;

export interface Matrix {
  cells: HarnessCell[];
  gaps: MatrixGap[];
}

export interface MatrixFilter {
  vendors?: string[];
  modes?: TrafficMode[];
  platforms?: string[];
}

/**
 * Expands the vendor profiles and controls into one cell per vendor x mode x platform
 * (x variant). Modes a vendor has no profile for become gaps, so the coverage report
 * shows them instead of leaving them out silently.
 */
export function buildMatrix(filter: MatrixFilter = {}, vendors: readonly VendorProfile[] = VENDORS): Matrix {
  const cells: HarnessCell[] = [];
  const gaps: MatrixGap[] = [];

  for (const v of vendors) {
    for (const mode of AI_MODES) {
      const profile = v.modes[mode];
      if (!profile) {
        gaps.push({ vendor: v.id, mode, reason: v.gaps?.[mode] || 'No profile yet.' });
        continue;
      }
      if (mode === 'training_crawl' || mode === 'search_index' || mode === 'user_fetch') {
        cells.push(serverCell(v, mode, profile as ModeProfile));
      } else if (mode === 'browser_agent') {
        cells.push(...browserAgentCells(v, profile as ModeProfile));
      } else {
        cells.push(...linkClickCells(v, profile as LinkClickProfile));
      }
    }
  }
  cells.push(...controlCells());
  cells.push(...shortcutControlCells());
  cells.push(...claimControlCells());

  const keep = (c: HarnessCell) =>
    (!filter.vendors?.length || filter.vendors.includes(c.label.vendor)) &&
    (!filter.modes?.length || filter.modes.includes(c.label.mode)) &&
    (!filter.platforms?.length || filter.platforms.includes(c.label.platform));
  const gapKeep = (g: MatrixGap) =>
    (!filter.vendors?.length || filter.vendors.includes(g.vendor)) && (!filter.modes?.length || filter.modes.includes(g.mode));

  const out = cells.filter(keep);
  assertUniqueIds(out);
  return { cells: out, gaps: gaps.filter(gapKeep) };
}

function serverCell(v: VendorProfile, mode: 'training_crawl' | 'search_index' | 'user_fetch', p: ModeProfile): HarnessCell {
  return {
    id: `${v.id}.${mode}.server`,
    label: {
      vendor: v.id,
      family: v.family,
      mode,
      platform: 'server',
      actorType: mode === 'training_crawl' ? 'ai_crawler' : 'ai_agent',
      runsJs: false,
      basis: p.basis,
      sourceUrl: p.sourceUrl,
    },
    userAgent: p.userAgent || '',
    headers: { ...(p.headers || {}) },
    ipSource: p.ipSource,
    rangeList: p.rangeList,
    asn: p.asn,
    rdnsHost: p.rdnsHost,
    signs: p.signs,
    note: p.note,
  };
}

function browserAgentCells(v: VendorProfile, p: ModeProfile): HarnessCell[] {
  const platforms = p.platforms || CLIENT_PLATFORMS;
  return platforms.map((platform) => {
    const t = browserTemplate(platform, { version: BASE_BROWSER_VERSION, desktopBrowser: p.desktopBrowser });
    return {
      id: `${v.id}.browser_agent.${platform}`,
      label: {
        vendor: v.id,
        family: v.family,
        mode: 'browser_agent',
        platform,
        actorType: 'ai_agent',
        agentHost: p.agentHost,
        runsJs: true,
        basis: p.basis,
        sourceUrl: p.sourceUrl,
      },
      userAgent: p.userAgent || t.userAgent,
      headers: { ...t.headers, ...(p.headers || {}) },
      ipSource: p.ipSource,
      asn: p.asn,
      signs: p.signs,
      sensor: p.sensor,
      note: p.note,
    };
  });
}

function linkClickCells(v: VendorProfile, p: LinkClickProfile): HarnessCell[] {
  const cells: HarnessCell[] = [];
  const platforms = p.platforms || CLIENT_PLATFORMS;
  for (const platform of platforms) {
    const opens: readonly LinkOpen[] = p.linkOpen?.[platform] || ['default_browser'];
    for (const linkOpen of opens) {
      const referrer = linkReferrer(p, linkOpen);
      const t = browserTemplate(platform, {
        version: BASE_BROWSER_VERSION,
        linkOpen,
        androidPackage: p.androidPackage,
        crossSite: !!referrer,
      });
      const inApp = linkOpen === 'android_webview' || linkOpen === 'ios_webview' || linkOpen === 'custom_tab' || linkOpen === 'ios_safari_view';
      cells.push({
        id: `${v.id}.app_link_click.${platform}${linkOpen === 'default_browser' ? '' : `.${linkOpen}`}`,
        label: {
          vendor: v.id,
          family: v.family,
          mode: 'app_link_click',
          platform,
          actorType: 'human_browser',
          referralType: 'ai_answer',
          referralSource: p.referralSource,
          inApp: inApp ? { app: p.appName, linkOpen } : undefined,
          runsJs: true,
          basis: p.basis,
          sourceUrl: p.sourceUrl,
        },
        userAgent: t.userAgent,
        headers: { ...t.headers },
        ipSource: 'residential',
        referrer,
        utmSource: p.utmSource,
        sensor: SENSOR.person,
        note: p.note,
      });
    }
  }
  return cells;
}

/**
 * The referrer a link click carries. Desktop and mobile web send the web app's origin.
 * Android Custom Tabs can pass android-app://<package>/. WebViews and iOS in-app
 * views usually send none, so only utm_source (if any) is left.
 */
function linkReferrer(p: LinkClickProfile, linkOpen: LinkOpen): string | undefined {
  switch (linkOpen) {
    case 'custom_tab':
      return p.androidPackage ? `android-app://${p.androidPackage}/` : undefined;
    case 'android_webview':
    case 'ios_webview':
    case 'ios_safari_view':
      return undefined;
    default:
      return p.referrer;
  }
}

function controlCells(): HarnessCell[] {
  const cells: HarnessCell[] = [];

  for (const s of CONTROLS.searchCrawlers) {
    cells.push({
      id: `${s.id}.search_crawl.server`,
      label: { vendor: s.vendor, family: s.family, mode: 'search_crawl', platform: 'server', actorType: 'search_crawler', runsJs: false, basis: s.basis, sourceUrl: s.sourceUrl },
      userAgent: s.userAgent,
      headers: { accept: '*/*', 'accept-encoding': 'gzip, deflate, br' },
      ipSource: 'vendor_published',
    });
  }

  for (const platform of CLIENT_PLATFORMS) {
    const direct = browserTemplate(platform, { version: BASE_BROWSER_VERSION });
    cells.push({
      id: `human.human_visit.${platform}.direct`,
      label: { vendor: 'none', family: 'VerifiedHuman', mode: 'human_visit', platform, actorType: 'human_browser', referralType: 'direct', runsJs: true, basis: 'assumed' },
      userAgent: direct.userAgent,
      headers: { ...direct.headers },
      ipSource: 'residential',
      sensor: SENSOR.person,
    });
    for (const r of CONTROLS.humanReferrers) {
      const t = browserTemplate(platform, { version: BASE_BROWSER_VERSION, crossSite: true });
      cells.push({
        id: `human.human_visit.${platform}.${r.id}`,
        label: { vendor: 'none', family: 'VerifiedHuman', mode: 'human_visit', platform, actorType: 'human_browser', referralType: r.type, referralSource: r.source, runsJs: true, basis: 'assumed' },
        userAgent: t.userAgent,
        headers: { ...t.headers },
        ipSource: 'residential',
        referrer: r.referrer,
        sensor: SENSOR.person,
      });
    }
  }

  for (const s of CONTROLS.scripts) {
    cells.push({
      id: `script.script.server.${s.id}`,
      label: { vendor: 'none', family: 'DeveloperTool', mode: 'script', platform: 'server', actorType: 'automation_tool', runsJs: false, basis: 'assumed' },
      userAgent: s.userAgent,
      headers: { ...s.headers },
      ipSource: 'datacenter',
      asn: 14061,
    });
  }

  // Headless browser automation with default settings (webdriver flag on).
  const headless = browserTemplate('linux', { version: BASE_BROWSER_VERSION });
  cells.push({
    id: 'script.script.linux.headless_chrome',
    label: { vendor: 'none', family: 'HeadlessBrowser', mode: 'script', platform: 'linux', actorType: 'automation_tool', runsJs: true, basis: 'assumed' },
    userAgent: headless.userAgent.replace('Chrome/', 'HeadlessChrome/'),
    headers: { ...headless.headers },
    ipSource: 'datacenter',
    asn: 14061,
    sensor: SENSOR.automation,
  });

  return cells;
}

/**
 * Cells that remove label shortcuts the pilot found in the first matrix (DEC-017): every
 * agent came direct, every cloud agent ran on Linux, every human sent behaviour signals, and
 * no agent moved the pointer. These are controls, not claims about a vendor: the agents
 * belong to no vendor and their profiles are assumed.
 */
function shortcutControlCells(): HarnessCell[] {
  const cells: HarnessCell[] = [];
  const agent = (id: string, platform: ClientPlatform, extra: Omit<Partial<HarnessCell>, 'label'> & { label?: Partial<HarnessCell['label']> }, crossSite = false): HarnessCell => {
    const t = browserTemplate(platform, { version: BASE_BROWSER_VERSION, crossSite });
    const { label, ...rest } = extra;
    return {
      id,
      label: { vendor: 'none', family: 'AutonomousAgent', mode: 'browser_agent', platform, actorType: 'ai_agent', runsJs: true, basis: 'assumed', ...label },
      userAgent: t.userAgent,
      headers: { ...t.headers },
      ipSource: 'residential',
      ...rest,
    };
  };

  for (const platform of CLIENT_PLATFORMS) {
    // An agent in the person's own browser that arrives from a search result, a social post or an AI answer.
    for (const r of CONTROLS.agentReferrers) {
      cells.push(
        agent(`agent.browser_agent.${platform}.ref_${r.id}`, platform, { referrer: r.referrer, sensor: SENSOR.local_agent_default, label: { agentHost: 'local', referralType: r.type, referralSource: r.source } }, true)
      );
    }
    // An agent that moves the pointer by script.
    cells.push(agent(`agent.browser_agent.${platform}.scripted`, platform, { sensor: SENSOR.scripted_agent, label: { agentHost: 'local' } }));
  }
  // Cloud agents with no vendor, on every desktop platform (most hosted browser agents run Linux).
  for (const platform of ['linux', 'windows', 'macos'] as const) {
    cells.push(agent(`agent.browser_agent.${platform}.cloud`, platform, { ipSource: 'datacenter', asn: 14061, sensor: SENSOR.cloud_agent_default, label: { agentHost: 'cloud' } }));
  }

  // People on a default install: no behaviour signals.
  for (const platform of CLIENT_PLATFORMS) {
    const direct = browserTemplate(platform, { version: BASE_BROWSER_VERSION });
    cells.push({
      id: `human.human_visit.${platform}.direct_default`,
      label: { vendor: 'none', family: 'VerifiedHuman', mode: 'human_visit', platform, actorType: 'human_browser', referralType: 'direct', runsJs: true, basis: 'assumed' },
      userAgent: direct.userAgent,
      headers: { ...direct.headers },
      ipSource: 'residential',
      sensor: SENSOR.person_default,
    });
    for (const r of CONTROLS.humanReferrers) {
      const t = browserTemplate(platform, { version: BASE_BROWSER_VERSION, crossSite: true });
      cells.push({
        id: `human.human_visit.${platform}.${r.id}_default`,
        label: { vendor: 'none', family: 'VerifiedHuman', mode: 'human_visit', platform, actorType: 'human_browser', referralType: r.type, referralSource: r.source, runsJs: true, basis: 'assumed' },
        userAgent: t.userAgent,
        headers: { ...t.headers },
        ipSource: 'residential',
        referrer: r.referrer,
        sensor: SENSOR.person_default,
      });
    }
  }
  return cells;
}

/**
 * Cells for traffic that claims to be something it is not, and for crawlers nobody declared (DEC-027).
 * - A script that sends an AI agent's or an AI search indexer's User-Agent from an ordinary data centre
 *   address. True label: automation_tool. The classifier can only call it an agent at the fast path's low
 *   confidence, so these cells measure the cost of trusting a declared User-Agent. They use the session
 *   pattern of the agent they imitate, so timing does not give them away.
 * - A crawler with its own User-Agent that no registry lists, from a data centre and from a residential
 *   address. True label: automation_tool, because nothing about it is a known AI or search crawler;
 *   `unknown` is a fair answer for these and the report shows it separately.
 * All profiles are assumed. The agents belong to no vendor.
 */
function claimControlCells(): HarnessCell[] {
  const server = (id: string, family: string, userAgent: string, extra: Partial<HarnessCell>): HarnessCell => ({
    id,
    label: { vendor: 'none', family, mode: 'script', platform: 'server', actorType: 'automation_tool', runsJs: false, basis: 'assumed' },
    userAgent,
    headers: { accept: '*/*', 'accept-encoding': 'gzip, deflate, br' },
    ipSource: 'datacenter',
    asn: 14061,
    ...extra,
  });
  return [
    server('claim.script.server.claims_chatgpt_user', 'SpoofedAgent', 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot', {
      sessionPattern: 'single_fetch',
      note: 'A script that sends the ChatGPT-User User-Agent from a generic datacenter address and fetches a page or two.',
    }),
    server('claim.script.server.claims_search_indexer', 'SpoofedAgent', 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot', {
      sessionPattern: 'crawl',
      note: 'A script that sends the OAI-SearchBot User-Agent from a generic datacenter address, fetches robots.txt and crawls.',
    }),
    server('crawler.script.server.undeclared_datacenter', 'UndeclaredCrawler', 'Mozilla/5.0 (compatible; ExampleCrawler/2.1; +https://crawler.example.net/about)', {
      sessionPattern: 'crawl',
      note: 'A crawler with its own User-Agent that no registry lists, from a datacenter address.',
    }),
    server('crawler.script.server.undeclared_residential', 'UndeclaredCrawler', 'Mozilla/5.0 (compatible; ExampleCrawler/2.1; +https://crawler.example.net/about)', {
      ipSource: 'residential',
      asn: undefined,
      sessionPattern: 'crawl',
      note: 'The same undeclared crawler behind a residential proxy.',
    }),
  ];
}

function assertUniqueIds(cells: HarnessCell[]): void {
  const seen = new Set<string>();
  for (const c of cells) {
    if (!/^[a-z0-9._-]+$/.test(c.id)) throw new Error(`Invalid cell id: ${c.id}`);
    if (seen.has(c.id)) throw new Error(`Duplicate cell id: ${c.id}`);
    seen.add(c.id);
  }
}
