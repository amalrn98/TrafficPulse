import { HarnessRecord, Prediction } from './dataset';
import { MatrixGap, TrafficMode } from './types';

type View = 'middleware' | 'browser_sensor' | 'combined';
const VIEWS: View[] = ['middleware', 'browser_sensor', 'combined'];

export interface ViewStats {
  /** Events this view saw. */
  seen: number;
  /** Seen events with the correct actor label. */
  correct: number;
  /** Seen events labelled unknown. */
  unknown: number;
}

export interface ModeSummary {
  mode: TrafficMode;
  events: number;
  views: Record<View, ViewStats>;
  /** Events with an expected referral, and how many the middleware view got right. */
  referralExpected: number;
  referralCorrect: number;
}

export interface CellSummary {
  cellId: string;
  mode: TrafficMode;
  basis: string;
  expected: string;
  events: number;
  /** Most common prediction per view, or "-" when the view saw nothing. */
  predicted: Record<View, string>;
  correct: Record<View, number>;
  seen: Record<View, number>;
  referral: string;
}

/**
 * Client environment accuracy for visits from a person's device, grouped by how the page
 * was opened. Read from the middleware view (the server sees every page view).
 * - platformCorrect: detected OS equals the cell's platform
 * - webviewCorrect: in-app browser detected exactly when the page opened in a WebView
 * - appExpected / appNamed: WebView visits, and those where the app was named correctly
 */
export interface ClientEnvSummary {
  linkOpen: string;
  events: number;
  platformCorrect: number;
  webviewCorrect: number;
  appExpected: number;
  appNamed: number;
}

export interface HarnessSummary {
  events: number;
  byProvenance: Record<string, number>;
  modes: ModeSummary[];
  clientEnv: ClientEnvSummary[];
  cells: CellSummary[];
  gaps: MatrixGap[];
}

const MODE_ORDER: TrafficMode[] = ['training_crawl', 'search_index', 'user_fetch', 'browser_agent', 'app_link_click', 'search_crawl', 'human_visit', 'script'];

export function summarize(records: HarnessRecord[], gaps: MatrixGap[] = []): HarnessSummary {
  const byProvenance: Record<string, number> = {};
  const modes = new Map<TrafficMode, ModeSummary>();
  const cells = new Map<string, { s: CellSummary; votes: Record<View, Map<string, number>> }>();
  const clientEnv = new Map<string, ClientEnvSummary>();

  for (const r of records) {
    // Patched-browser rows are counted apart from plain driven-browser rows
    const provKey = r.browser?.variant === 'stealth' ? `${r.provenance}+stealth` : r.provenance;
    byProvenance[provKey] = (byProvenance[provKey] || 0) + 1;

    const m = modes.get(r.label.mode) || {
      mode: r.label.mode,
      events: 0,
      views: emptyViews(),
      referralExpected: 0,
      referralCorrect: 0,
    };
    m.events++;

    let c = cells.get(r.cellId);
    if (!c) {
      c = {
        s: {
          cellId: r.cellId,
          mode: r.label.mode,
          basis: r.label.basis,
          expected: r.label.actorType + (r.label.referralType ? ` (${r.label.referralType}${r.label.referralSource ? `:${r.label.referralSource}` : ''})` : ''),
          events: 0,
          predicted: { middleware: '-', browser_sensor: '-', combined: '-' },
          correct: { middleware: 0, browser_sensor: 0, combined: 0 },
          seen: { middleware: 0, browser_sensor: 0, combined: 0 },
          referral: '-',
        },
        votes: { middleware: new Map(), browser_sensor: new Map(), combined: new Map() },
      };
      cells.set(r.cellId, c);
    }
    c.s.events++;

    for (const v of VIEWS) {
      const p = r.predictions[v];
      if (!p) continue;
      const ok = p.actorType === r.label.actorType;
      m.views[v].seen++;
      if (ok) m.views[v].correct++;
      if (p.actorType === 'unknown') m.views[v].unknown++;
      c.s.seen[v]++;
      if (ok) c.s.correct[v]++;
      c.votes[v].set(p.actorType, (c.votes[v].get(p.actorType) || 0) + 1);
    }

    if (r.label.referralType) {
      m.referralExpected++;
      const p = referralView(r);
      const ok = !!p && referralMatches(p, r);
      if (ok) m.referralCorrect++;
      c.s.referral = p ? `${p.referralType}${p.referralSource ? `:${p.referralSource}` : ''}${ok ? '' : ' (wrong)'}` : '-';
    }
    modes.set(r.label.mode, m);

    const client = r.predictions.middleware?.client;
    if (client && r.label.platform !== 'server' && (r.label.mode === 'app_link_click' || r.label.mode === 'human_visit')) {
      const linkOpen = r.label.inApp?.linkOpen || 'default_browser';
      const e = clientEnv.get(linkOpen) || { linkOpen, events: 0, platformCorrect: 0, webviewCorrect: 0, appExpected: 0, appNamed: 0 };
      const webview = linkOpen === 'android_webview' || linkOpen === 'ios_webview';
      e.events++;
      if (client.os === r.label.platform) e.platformCorrect++;
      if (client.inApp === webview) e.webviewCorrect++;
      if (webview && r.label.inApp?.app) {
        e.appExpected++;
        if (client.app === r.label.inApp.app) e.appNamed++;
      }
      clientEnv.set(linkOpen, e);
    }
  }

  for (const c of cells.values()) {
    for (const v of VIEWS) {
      const top = [...c.votes[v].entries()].sort((a, b) => b[1] - a[1])[0];
      if (top) c.s.predicted[v] = top[0];
    }
  }

  return {
    events: records.length,
    byProvenance,
    modes: MODE_ORDER.filter((m) => modes.has(m)).map((m) => modes.get(m)!),
    clientEnv: [...clientEnv.values()].sort((a, b) => a.linkOpen.localeCompare(b.linkOpen)),
    cells: [...cells.values()].map((c) => c.s).sort((a, b) => MODE_ORDER.indexOf(a.mode) - MODE_ORDER.indexOf(b.mode) || a.cellId.localeCompare(b.cellId)),
    gaps,
  };
}

/** Referral is judged on the middleware view, falling back to the sensor view. */
function referralView(r: HarnessRecord): Prediction | undefined {
  return r.predictions.middleware || r.predictions.browser_sensor;
}

function referralMatches(p: Prediction, r: HarnessRecord): boolean {
  if (p.referralType !== r.label.referralType) return false;
  return !r.label.referralSource || p.referralSource === r.label.referralSource;
}

function emptyViews(): Record<View, ViewStats> {
  return {
    middleware: { seen: 0, correct: 0, unknown: 0 },
    browser_sensor: { seen: 0, correct: 0, unknown: 0 },
    combined: { seen: 0, correct: 0, unknown: 0 },
  };
}

function pct(n: number, d: number): string {
  return d ? `${Math.round((n / d) * 100)}%` : '-';
}

const VIEW_LABEL: Record<View, string> = { middleware: 'Middleware', browser_sensor: 'Sensor', combined: 'Both' };

/** Markdown coverage report: per-mode accuracy per tier, per-cell results and gaps. */
export function renderMarkdown(s: HarnessSummary, title = 'Agent test harness report'): string {
  const out: string[] = [];
  out.push(`# ${title}`, '');
  const prov = Object.entries(s.byProvenance).map(([k, v]) => `${k}: ${v}`).join(', ') || 'none';
  out.push(`Events: ${s.events} (${prov}).`, '');
  if (!s.byProvenance.real_agent) {
    out.push('No `real_agent` events: these numbers show what each tier sees if the profiles are right. They are not accuracy on real traffic.', '');
  }

  out.push('## By mode', '');
  out.push('"Seen" is the share of events a tier received. "Correct" is the share of seen events with the right actor label.', '');
  out.push('| Mode | Events | Middleware seen | Middleware correct | Sensor seen | Sensor correct | Both correct | Referral correct |');
  out.push('| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const m of s.modes) {
    out.push(
      `| ${m.mode} | ${m.events} | ${pct(m.views.middleware.seen, m.events)} | ${pct(m.views.middleware.correct, m.views.middleware.seen)} | ${pct(m.views.browser_sensor.seen, m.events)} | ${pct(m.views.browser_sensor.correct, m.views.browser_sensor.seen)} | ${pct(m.views.combined.correct, m.views.combined.seen)} | ${m.referralExpected ? pct(m.referralCorrect, m.referralExpected) : '-'} |`
    );
  }
  out.push('');

  if (s.clientEnv.length) {
    out.push('## Client environment', '');
    out.push('Visits from a person\'s device (link clicks and human visits), middleware view, by how the page opened. "In-app right" means a WebView was detected exactly when the page opened in one. "App named" counts WebView visits where the app was named correctly.', '');
    out.push('| Opened in | Events | Platform right | In-app right | App named |');
    out.push('| :--- | ---: | ---: | ---: | ---: |');
    for (const e of s.clientEnv) {
      out.push(`| ${e.linkOpen} | ${e.events} | ${pct(e.platformCorrect, e.events)} | ${pct(e.webviewCorrect, e.events)} | ${e.appExpected ? `${pct(e.appNamed, e.appExpected)} (${e.appNamed}/${e.appExpected})` : '-'} |`);
    }
    out.push('');
  }

  out.push('## By cell', '');
  out.push(`| Cell | Basis | Expected | ${VIEWS.map((v) => VIEW_LABEL[v]).join(' | ')} | Referral |`);
  out.push(`| :--- | :--- | :--- | ${VIEWS.map(() => ':---').join(' | ')} | :--- |`);
  for (const c of s.cells) {
    const views = VIEWS.map((v) => (c.seen[v] ? `${c.predicted[v]}${c.correct[v] === c.seen[v] ? '' : c.correct[v] ? ` (${c.correct[v]}/${c.seen[v]} right)` : ' (wrong)'}` : 'not seen'));
    out.push(`| ${c.cellId} | ${c.basis} | ${c.expected} | ${views.join(' | ')} | ${c.referral} |`);
  }
  out.push('');

  if (s.gaps.length) {
    out.push('## Gaps', '', 'Vendor modes the matrix has no profile for.', '');
    out.push('| Vendor | Mode | Reason |', '| :--- | :--- | :--- |');
    for (const g of s.gaps) out.push(`| ${g.vendor} | ${g.mode} | ${g.reason} |`);
    out.push('');
  }
  return out.join('\n');
}
