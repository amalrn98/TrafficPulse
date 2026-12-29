import { SITE_CONFIGS, SessionRecord, SiteConfig } from './sessions';
import { TrafficMode } from './types';

export interface SessionStats {
  sessions: number;
  /** Sessions whose label equals the true actor label. */
  correct: number;
  /** Sessions labelled unknown (the share that cannot be classified, README question 4). */
  unknown: number;
  /** The same counts for the first request alone, as the single-request baseline. */
  firstCorrect: number;
  firstUnknown: number;
  /** Sessions where the session label differs from the first request's label. */
  changed: number;
  /** Sessions the first request labelled correctly that the session labelled unknown (accuracy lost). */
  correctToUnknown: number;
  /** Sessions the first request labelled wrongly that the session labelled unknown (a wrong label withdrawn). */
  wrongToUnknown: number;
  /** Times each session evidence code fired. */
  codes: Record<string, number>;
}

export interface SessionModeSummary {
  mode: TrafficMode;
  pageViews: number;
  byConfig: Record<SiteConfig, SessionStats>;
}

const MODE_ORDER: TrafficMode[] = ['training_crawl', 'search_index', 'user_fetch', 'browser_agent', 'app_link_click', 'search_crawl', 'human_visit', 'script'];

function empty(): SessionStats {
  return { sessions: 0, correct: 0, unknown: 0, firstCorrect: 0, firstUnknown: 0, changed: 0, correctToUnknown: 0, wrongToUnknown: 0, codes: {} };
}

export function summarizeSessions(records: SessionRecord[]): SessionModeSummary[] {
  const modes = new Map<TrafficMode, SessionModeSummary>();
  for (const r of records) {
    const m = modes.get(r.label.mode) || { mode: r.label.mode, pageViews: 0, byConfig: { middleware_only: empty(), both_tiers: empty() } };
    modes.set(r.label.mode, m);
    m.pageViews += r.pageViews;
    for (const cfg of SITE_CONFIGS) {
      const st = m.byConfig[cfg];
      const s = r.session[cfg];
      const f = r.firstRequest[cfg];
      st.sessions++;
      if (s.actorType === r.label.actorType) st.correct++;
      if (s.actorType === 'unknown') st.unknown++;
      if (f.actorType === r.label.actorType) st.firstCorrect++;
      if (f.actorType === 'unknown') st.firstUnknown++;
      if (s.actorType !== f.actorType) st.changed++;
      if (s.actorType === 'unknown' && f.actorType !== 'unknown') {
        if (f.actorType === r.label.actorType) st.correctToUnknown++;
        else st.wrongToUnknown++;
      }
      for (const c of s.codes) st.codes[c] = (st.codes[c] || 0) + 1;
    }
  }
  return [...modes.values()].sort((a, b) => MODE_ORDER.indexOf(a.mode) - MODE_ORDER.indexOf(b.mode));
}

const pct = (n: number, d: number) => (d ? `${((100 * n) / d).toFixed(1)}%` : '-');

function overall(summary: SessionModeSummary[], cfg: SiteConfig): SessionStats {
  const t = empty();
  for (const m of summary) {
    const s = m.byConfig[cfg];
    t.sessions += s.sessions;
    t.correct += s.correct;
    t.unknown += s.unknown;
    t.firstCorrect += s.firstCorrect;
    t.firstUnknown += s.firstUnknown;
    t.changed += s.changed;
    t.correctToUnknown += s.correctToUnknown;
    t.wrongToUnknown += s.wrongToUnknown;
    for (const [k, v] of Object.entries(s.codes)) t.codes[k] = (t.codes[k] || 0) + v;
  }
  return t;
}

/** Markdown table for one run: first request against whole session, per mode and site setup. */
export function renderSessionsMarkdown(records: SessionRecord[], title = 'Session judgment on multi-page visits'): string {
  const summary = summarizeSessions(records);
  const control = records.length > 0 && records.every((r) => r.control);
  const out: string[] = [`# ${title}`, ''];
  out.push(
    control
      ? 'Control run: every mode uses one shared pattern (no robots.txt, moderate pace), so timing evidence cannot tell modes apart.'
      : 'Assumed patterns: page count, pace and robots.txt fetching per mode are written by the harness author, not measured from real agents. Compare with the control run.',
    '',
    'Traffic is simulated. A label is correct when it equals the true actor class; `unknown` counts as not correct and is also shown on its own. The first page is the first request alone (middleware only, or the combined view of both tiers, which a real site does not store). Correct to unknown is accuracy lost; wrong to unknown is a wrong label withdrawn.',
    ''
  );
  for (const cfg of SITE_CONFIGS) {
    out.push(`## ${cfg === 'middleware_only' ? 'Site with middleware only' : 'Site with middleware and browser sensor'}`, '');
    out.push('| Mode | Sessions | Page views | First page correct | Session correct | First page unknown | Session unknown | Label changed | Correct to unknown | Wrong to unknown | Evidence codes fired |');
    out.push('|---|---|---|---|---|---|---|---|---|---|---|');
    const rows = [...summary.map((m) => ({ name: m.mode as string, pv: m.pageViews, s: m.byConfig[cfg] }))];
    const total = overall(summary, cfg);
    rows.push({ name: 'all modes', pv: summary.reduce((a, m) => a + m.pageViews, 0), s: total });
    for (const { name, pv, s } of rows) {
      const codes = Object.entries(s.codes)
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => `${k} ${v}`)
        .join(', ');
      out.push(`| ${name} | ${s.sessions} | ${pv} | ${pct(s.firstCorrect, s.sessions)} | ${pct(s.correct, s.sessions)} | ${pct(s.firstUnknown, s.sessions)} | ${pct(s.unknown, s.sessions)} | ${pct(s.changed, s.sessions)} | ${s.correctToUnknown} | ${s.wrongToUnknown} | ${codes || '-'} |`);
    }
    out.push('');
  }
  return out.join('\n');
}

/** Control and assumed runs side by side: the share of the result that comes from the assumed patterns. */
export function renderSessionComparison(assumed: SessionRecord[], control: SessionRecord[]): string {
  const a = summarizeSessions(assumed);
  const c = summarizeSessions(control);
  const out: string[] = ['# Assumed patterns against the control', '', 'The control gives every mode the same pattern. The gap shows how much of the session result comes from the patterns the harness author wrote.', ''];
  for (const cfg of SITE_CONFIGS) {
    out.push(`## ${cfg === 'middleware_only' ? 'Middleware only' : 'Middleware and browser sensor'}`, '', '| Mode | Session correct (assumed) | Session correct (control) | Session unknown (assumed) | Session unknown (control) |', '|---|---|---|---|---|');
    for (const m of a) {
      const ctl = c.find((x) => x.mode === m.mode);
      const s = m.byConfig[cfg];
      const t = ctl?.byConfig[cfg];
      out.push(`| ${m.mode} | ${pct(s.correct, s.sessions)} | ${t ? pct(t.correct, t.sessions) : '-'} | ${pct(s.unknown, s.sessions)} | ${t ? pct(t.unknown, t.sessions) : '-'} |`);
    }
    const sa = overall(a, cfg);
    const sc = overall(c, cfg);
    out.push(`| all modes | ${pct(sa.correct, sa.sessions)} | ${pct(sc.correct, sc.sessions)} | ${pct(sa.unknown, sa.sessions)} | ${pct(sc.unknown, sc.sessions)} |`, '');
  }
  return out.join('\n');
}
