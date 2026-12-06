import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { ClientTelemetrySignals, KnownFacts, SessionEventInput, SessionResult, classifySession, sessionInteraction } from '@trafficpulse/classifier';
import { buildMatrix, MatrixFilter } from './matrix';
import { simulateNetwork } from './network';
import { TestSite } from './site';
import { HarnessRecord, Prediction, buildRecord } from './dataset';
import { runSimulatedVisit } from './drivers/simulated';
import { loadTrackerScript, newRunId } from './run';
import { GroundTruth, ProfileBasis, TrafficMode } from './types';

/**
 * Multi-page visits, to measure session judgment (DEC-014, DEC-023).
 *
 * A session here is one visitor (one User-Agent, headers and address for the whole
 * session) viewing several pages. Each page produces the same two events a real site
 * would store: the middleware request and, for clients that run JavaScript, the sensor
 * event. Timestamps are assigned from the pattern, not waited for. The per-event
 * classification is the same as in the single-request harness; `classifySession` is then
 * called on the events exactly as the dashboard does (apps/dashboard/src/lib/sessions.ts).
 *
 * The patterns (page count, gap between pages, whether robots.txt is fetched) are assumed.
 * They are written by the harness author, not measured from real agents, and the timing
 * evidence in session judgment reads them directly. So every run also has a control in
 * which all modes share one pattern. The distance between the two runs is what the
 * assumed patterns contribute.
 */

export const SESSION_SCHEMA = 'trafficpulse.harness.session/1';

export interface SessionPattern {
  id: string;
  basis: ProfileBasis;
  /** Fetches /robots.txt before the first page. */
  robots: boolean;
  /** Page views per session, inclusive. */
  views: [number, number];
  /** Median gap between page views, in seconds, and the spread of the gaps (log-normal sigma). */
  gapMedianSec: number;
  gapSigma: number;
  note: string;
}

const ASSUMED = 'Assumed, not measured. No vendor documents this.';

const PERSON: SessionPattern = { id: 'person_browsing', basis: 'assumed', robots: false, views: [2, 6], gapMedianSec: 40, gapSigma: 0.8, note: ASSUMED };
const CRAWLER: SessionPattern = { id: 'crawl', basis: 'assumed', robots: true, views: [8, 30], gapMedianSec: 2, gapSigma: 0.5, note: 'robots.txt first is documented for the major crawlers; page count and pace are assumed.' };

const PATTERNS: Record<TrafficMode, SessionPattern> = {
  human_visit: PERSON,
  app_link_click: { ...PERSON, id: 'link_click_visit', views: [1, 4] },
  browser_agent: { id: 'agent_task', basis: 'assumed', robots: false, views: [3, 8], gapMedianSec: 6, gapSigma: 0.35, note: ASSUMED },
  user_fetch: { id: 'single_fetch', basis: 'assumed', robots: false, views: [1, 2], gapMedianSec: 3, gapSigma: 0.3, note: ASSUMED },
  training_crawl: CRAWLER,
  search_index: CRAWLER,
  search_crawl: CRAWLER,
  script: { id: 'fast_script', basis: 'assumed', robots: false, views: [10, 40], gapMedianSec: 0.5, gapSigma: 0.2, note: ASSUMED },
};

/** The same pattern for every mode: no robots.txt, a moderate pace and a moderate length. */
export const CONTROL_PATTERN: SessionPattern = {
  id: 'control_same_for_all',
  basis: 'assumed',
  robots: false,
  views: [3, 8],
  gapMedianSec: 10,
  gapSigma: 0.6,
  note: 'Control: every mode gets this pattern, so timing evidence cannot tell modes apart.',
};

const PATTERN_BY_ID: Record<string, SessionPattern> = Object.fromEntries([...Object.values(PATTERNS), PERSON].map((p) => [p.id, p]));

/**
 * The pattern for a cell. A cell can name another pattern (a script that claims an agent's User-Agent
 * behaves like that agent). The control gives every cell the one shared pattern.
 */
export function patternFor(mode: TrafficMode, control: boolean, sessionPattern?: string): SessionPattern {
  if (control) return CONTROL_PATTERN;
  if (sessionPattern) {
    const named = PATTERN_BY_ID[sessionPattern];
    if (!named) throw new Error(`Unknown session pattern: ${sessionPattern}`);
    return named;
  }
  return PATTERNS[mode];
}

export type SiteConfig = 'middleware_only' | 'both_tiers';
export const SITE_CONFIGS: SiteConfig[] = ['middleware_only', 'both_tiers'];

export interface SessionOutcome {
  actorType: string;
  confidence: number;
  decidedBy: string;
  /** Session evidence codes that fired (`session:` prefix removed). */
  codes: string[];
}

export interface SessionRecord {
  schema: typeof SESSION_SCHEMA;
  runId: string;
  cellId: string;
  sessionIndex: number;
  provenance: 'simulated';
  control: boolean;
  pattern: SessionPattern;
  label: GroundTruth;
  pageViews: number;
  /** What the dashboard would store for the whole session, per site setup. */
  events: Record<SiteConfig, number>;
  /** The label the first request alone gets, per site setup (the single-request baseline). */
  firstRequest: Record<SiteConfig, { actorType: string; confidence: number }>;
  session: Record<SiteConfig, SessionOutcome>;
  classifierVersion: string;
}

export interface SessionRunOptions {
  filter?: MatrixFilter;
  /** Sessions per cell. Default 3. */
  sessionsPerCell?: number;
  /** Run the control (every mode shares one pattern) instead of the assumed patterns. */
  control?: boolean;
  runId?: string;
  outPath?: string;
  trackerScriptPath?: string;
  facts?: KnownFacts;
  log?: (line: string) => void;
}

export interface SessionRunResult {
  runId: string;
  records: SessionRecord[];
}

/** Small seeded generator (mulberry32), so a run is repeatable. */
export function seededRandom(seed: string): () => number {
  let a = createHash('sha256').update(seed).digest().readUInt32LE(0);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rand: () => number): number {
  const u = Math.max(rand(), 1e-9);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}

/** Page count and the timestamps (ms) of each page view, from a pattern. */
export function planSession(pattern: SessionPattern, rand: () => number, start = Date.UTC(2026, 0, 1)): { robotsAt?: number; viewAt: number[] } {
  const [lo, hi] = pattern.views;
  const n = lo + Math.floor(rand() * (hi - lo + 1));
  const viewAt: number[] = [];
  let t = start;
  const robotsAt = pattern.robots ? t : undefined;
  if (pattern.robots) t += 500 + Math.floor(rand() * 1500);
  for (let i = 0; i < n; i++) {
    viewAt.push(t);
    const gap = pattern.gapMedianSec * Math.exp(pattern.gapSigma * gaussian(rand));
    t += Math.max(100, Math.round(gap * 1000));
  }
  return { robotsAt, viewAt };
}

function toInput(p: Prediction, path: string, timestamp: number, ranJs: boolean, signals?: Record<string, any>): SessionEventInput {
  return {
    timestamp,
    path,
    actorType: p.actorType as SessionEventInput['actorType'],
    verificationStatus: p.verificationStatus as SessionEventInput['verificationStatus'],
    agentMode: p.agentMode,
    confidence: p.confidence,
    scores: p.scores as SessionEventInput['scores'],
    ranJs,
    // The same shared rule the dashboard uses (toSessionInput)
    ...sessionInteraction(ranJs ? (signals as ClientTelemetrySignals | undefined) : undefined),
  };
}

function outcome(r: SessionResult): SessionOutcome {
  return {
    actorType: r.actorType,
    confidence: r.confidence,
    decidedBy: r.decidedBy,
    codes: r.evidence.filter((e) => e.startsWith('session:')).map((e) => e.slice('session:'.length)),
  };
}

/**
 * Builds the session's events for each site setup from the per-page records, and labels
 * the session. A middleware-only site stores the request events and has no sensor; a site
 * with both tiers also stores the sensor event of each page that ran JavaScript.
 */
export function judgeSession(
  pages: HarnessRecord[],
  plan: { robotsAt?: number; viewAt: number[] }
): { events: Record<SiteConfig, number>; session: Record<SiteConfig, SessionOutcome>; firstRequest: Record<SiteConfig, { actorType: string; confidence: number }> } {
  const middleware: SessionEventInput[] = [];
  const sensor: SessionEventInput[] = [];
  const first = pages[0];
  if (plan.robotsAt !== undefined && first.predictions.middleware) {
    // The same client asks for /robots.txt with the same headers, so the request is classified like page 1.
    middleware.push(toInput(first.predictions.middleware, '/robots.txt', plan.robotsAt, false));
  }
  pages.forEach((rec, i) => {
    const path = `/page-${i + 1}`;
    const t = plan.viewAt[i];
    if (rec.predictions.middleware) middleware.push(toInput(rec.predictions.middleware, path, t, false));
    if (rec.predictions.browser_sensor) {
      const signals = rec.tiers.browser_sensor?.payload.clientSignals;
      // The sensor reports a moment after the page loads, inside the same page view
      sensor.push(toInput(rec.predictions.browser_sensor, path, t + 1500, true, signals));
    }
  });
  const mwResult = classifySession(middleware, { siteHasSensor: false });
  const bothResult = classifySession([...middleware, ...sensor], { siteHasSensor: true });
  const pick = (p?: Prediction) => ({ actorType: p?.actorType || 'unknown', confidence: p?.confidence ?? 0 });
  return {
    events: { middleware_only: middleware.length, both_tiers: middleware.length + sensor.length },
    session: { middleware_only: outcome(mwResult), both_tiers: outcome(bothResult) },
    firstRequest: { middleware_only: pick(first.predictions.middleware), both_tiers: pick(first.predictions.combined || first.predictions.middleware) },
  };
}

/** Runs sessions for every selected cell with the simulated driver. */
export async function runSessions(opts: SessionRunOptions = {}): Promise<SessionRunResult> {
  const log = opts.log || (() => {});
  const runId = opts.runId || newRunId();
  const perCell = Math.max(1, opts.sessionsPerCell ?? 3);
  const control = !!opts.control;
  const { cells } = buildMatrix(opts.filter);
  const site = new TestSite({ runId, trackerScript: loadTrackerScript(opts.trackerScriptPath) });
  await site.start();
  const records: SessionRecord[] = [];
  let sequence = 0;
  try {
    for (const cell of cells) {
      const pattern = patternFor(cell.label.mode, control, cell.sessionPattern);
      for (let s = 0; s < perCell; s++) {
        // One sequence per session: the User-Agent, headers and address stay the same on every page
        const seq = sequence++;
        const plan = planSession(pattern, seededRandom(`${cell.id}/${s}/${control}`));
        const sim = simulateNetwork(cell, seq);
        const pages: HarnessRecord[] = [];
        for (let i = 0; i < plan.viewAt.length; i++) {
          const visit = await runSimulatedVisit(site, runId, cell, seq);
          if (!visit) continue;
          pages.push(buildRecord({ visit, label: cell.label, provenance: 'simulated', net: { ip: sim.ip, ipSynthetic: true, network: sim.network, rdns: sim.rdns }, facts: opts.facts }));
        }
        if (!pages.length) {
          log(`No observation for ${cell.id} session ${s}.`);
          continue;
        }
        const judged = judgeSession(pages, { robotsAt: plan.robotsAt, viewAt: plan.viewAt.slice(0, pages.length) });
        records.push({
          schema: SESSION_SCHEMA,
          runId,
          cellId: cell.id,
          sessionIndex: s,
          provenance: 'simulated',
          control,
          pattern,
          label: cell.label,
          pageViews: pages.length,
          ...judged,
          classifierVersion: pages[0].classifierVersion,
        });
      }
    }
  } finally {
    await site.stop();
  }
  if (opts.outPath) appendSessionRecords(opts.outPath, records);
  return { runId, records };
}

export function appendSessionRecords(path: string, records: SessionRecord[]): void {
  if (!records.length) return;
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

export function readSessionRecords(path: string): SessionRecord[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as SessionRecord)
    .filter((r) => r.schema === SESSION_SCHEMA);
}
