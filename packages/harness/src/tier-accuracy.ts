import { HarnessRecord, Prediction } from './dataset';

/**
 * Accuracy per integration tier (README Phase 4, DEC-041).
 *
 * The harness records what each tier sent and the classifier's answer per view, so each
 * integration tier maps to one view:
 * - Tier 1, browser sensor only: the `browser_sensor` view. A visitor that runs no JavaScript
 *   sends nothing, so it is counted as missed.
 * - Tier 2, server integration: the `middleware` view.
 * - Tiers 1 and 2 together: the `combined` view, or the `middleware` view when no JavaScript
 *   ran (the site then stores only the server event).
 * - Tier 3 (server integration with an edge TLS fingerprint) is not measured: the harness
 *   sends no edge fields, and with no approved fingerprints Tier 3 gives Tier 2's labels.
 *
 * Two accuracies are given. "Of all" counts every event of the group, with a missed event as
 * wrong: what a site with only that tier sees. "Of seen" counts only events the tier received.
 * Repeats of one cell are not independent, so the 95% interval is computed on cells: a cell is
 * correct when most of its events are.
 */

export type TierKey = 'tier1' | 'tier2' | 'tier1_2';
export const TIER_KEYS: TierKey[] = ['tier1', 'tier2', 'tier1_2'];
const VIEW_OF: Record<TierKey, 'browser_sensor' | 'middleware' | 'combined'> = {
  tier1: 'browser_sensor',
  tier2: 'middleware',
  tier1_2: 'combined',
};
export const TIER_LABEL: Record<TierKey, string> = {
  tier1: 'Tier 1 (browser sensor)',
  tier2: 'Tier 2 (server integration)',
  tier1_2: 'Tiers 1 + 2',
};

export interface TierStats {
  events: number;
  cells: number;
  seen: number;
  correct: number;
  unknown: number;
  /** Seen events with a label other than the true one and other than unknown. */
  wrong: number;
  cellsCorrect: number;
  /** Wilson 95% interval of the cell accuracy. */
  cellCi95: [number, number];
}

export interface TierAccuracyGroup {
  /** Provenance, plus `+stealth` for patched driven browsers. */
  provenance: string;
  /** True actor class, or `all`. */
  actorType: string;
  tiers: Record<TierKey, TierStats>;
}

export interface TierAccuracyReport {
  events: number;
  classifierVersions: string[];
  groups: TierAccuracyGroup[];
}

export function wilson(k: number, n: number, z = 1.96): [number, number] {
  if (n === 0) return [NaN, NaN];
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}

const CLASS_ORDER = ['ai_agent', 'ai_crawler', 'search_crawler', 'automation_tool', 'human_browser'];

function provenanceOf(r: HarnessRecord): string {
  return r.browser?.variant === 'stealth' ? `${r.provenance}+stealth` : r.provenance;
}

function stats(records: HarnessRecord[], tier: TierKey): TierStats {
  const view = VIEW_OF[tier];
  const byCell = new Map<string, { n: number; ok: number }>();
  const s: TierStats = { events: records.length, cells: 0, seen: 0, correct: 0, unknown: 0, wrong: 0, cellsCorrect: 0, cellCi95: [NaN, NaN] };
  for (const r of records) {
    const p: Prediction | undefined = r.predictions[view] ?? (tier === 'tier1_2' ? r.predictions.middleware : undefined);
    const ok = !!p && p.actorType === r.label.actorType;
    if (p) {
      s.seen++;
      if (ok) s.correct++;
      else if (p.actorType === 'unknown') s.unknown++;
      else s.wrong++;
    }
    const c = byCell.get(r.cellId) || { n: 0, ok: 0 };
    c.n++;
    if (ok) c.ok++;
    byCell.set(r.cellId, c);
  }
  s.cells = byCell.size;
  s.cellsCorrect = [...byCell.values()].filter((c) => c.ok * 2 > c.n).length;
  s.cellCi95 = wilson(s.cellsCorrect, s.cells);
  return s;
}

export function tierAccuracy(records: HarnessRecord[]): TierAccuracyReport {
  const byProv = new Map<string, HarnessRecord[]>();
  for (const r of records) {
    const k = provenanceOf(r);
    byProv.set(k, [...(byProv.get(k) || []), r]);
  }
  const groups: TierAccuracyGroup[] = [];
  const provOrder = ['real_agent', 'driven_browser', 'driven_browser+stealth', 'simulated'];
  for (const prov of [...byProv.keys()].sort((a, b) => provOrder.indexOf(a) - provOrder.indexOf(b))) {
    const rows = byProv.get(prov)!;
    const make = (actorType: string, rs: HarnessRecord[]): TierAccuracyGroup => ({
      provenance: prov,
      actorType,
      tiers: Object.fromEntries(TIER_KEYS.map((t) => [t, stats(rs, t)])) as Record<TierKey, TierStats>,
    });
    groups.push(make('all', rows));
    const classes = [...new Set(rows.map((r) => r.label.actorType))].sort((a, b) => CLASS_ORDER.indexOf(a) - CLASS_ORDER.indexOf(b));
    for (const c of classes) groups.push(make(c, rows.filter((r) => r.label.actorType === c)));
  }
  return { events: records.length, classifierVersions: [...new Set(records.map((r) => r.classifierVersion))].sort(), groups };
}

const pct = (n: number, d: number) => (d ? `${((n / d) * 100).toFixed(1)}%` : '-');
const ci = (s: TierStats) => (Number.isFinite(s.cellCi95[0]) ? `${pct(s.cellsCorrect, s.cells)} (${(s.cellCi95[0] * 100).toFixed(0)}-${(s.cellCi95[1] * 100).toFixed(0)}%)` : '-');

const PROVENANCE_NOTE: Record<string, string> = {
  real_agent: 'Real vendor agents and crawlers visiting a test site. Network lookups are real.',
  driven_browser: 'A real Chromium driven by Playwright with each cell profile. Network lookups are synthetic.',
  'driven_browser+stealth': 'Driven Chromium with stealth patches. Network lookups are synthetic.',
  simulated: 'Plain HTTP requests replaying each cell profile, with a sensor payload built from the profile. Synthetic: this measures the classifier against our own profiles, not against real traffic.',
};

export function renderTierAccuracy(rep: TierAccuracyReport, title = 'Accuracy per integration tier'): string {
  const out: string[] = [`# ${title}`, ''];
  const real = rep.groups.some((g) => g.provenance === 'real_agent');
  if (!real) {
    out.push(
      '**No real-agent events.** Every number below comes from synthetic harness traffic. It shows what each tier gets right if the cell profiles are right. It is not accuracy on real traffic.',
      ''
    );
  }
  out.push(
    `Events: ${rep.events}. Classifier: ${rep.classifierVersions.join(', ')}. Generated by \`harness accuracy\`.`,
    '',
    '- **Of all**: correct events over every event in the group; an event the tier never received counts as wrong. This is what a site with only that tier gets.',
    '- **Of seen**: correct events over the events the tier received.',
    '- **Cells (95% CI)**: share of cells where most events are correct, with a Wilson interval over cells. Repeats of one cell are not independent, so this interval is the honest one.',
    '- **Unknown** and **Wrong** are shares of seen events. Wrong means a label other than the true one and other than `unknown`.',
    '- **Tier 3** (server integration with an edge TLS fingerprint) is not measured. The harness sends no edge fields, and until fingerprints are approved in the review queue Tier 3 gives the same labels as Tier 2 (DEC-033).',
    ''
  );
  let prov = '';
  for (const g of rep.groups) {
    if (g.provenance !== prov) {
      prov = g.provenance;
      out.push(`## ${prov}`, '', PROVENANCE_NOTE[prov] || '', '');
      out.push('| True class | Tier | Events | Seen | Of all | Of seen | Cells (95% CI) | Unknown | Wrong |', '| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    }
    for (const t of TIER_KEYS) {
      const s = g.tiers[t];
      out.push(
        `| ${g.actorType === 'all' ? '**all**' : g.actorType} | ${TIER_LABEL[t]} | ${s.events} | ${pct(s.seen, s.events)} | ${pct(s.correct, s.events)} | ${pct(s.correct, s.seen)} | ${ci(s)} | ${pct(s.unknown, s.seen)} | ${pct(s.wrong, s.seen)} |`
      );
    }
  }
  out.push('');
  return out.join('\n');
}
