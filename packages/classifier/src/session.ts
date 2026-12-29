import { LABEL_MARGIN, LABEL_THRESHOLD, SCORED_CLASSES } from './scoring/combine';
import { hasScriptedPointer } from './scoring/evidence';
import { ActorType, ClientTelemetrySignals, ScoredClass, VerificationStatus } from './types';

/**
 * Layer 3: session judgment. Looks at the requests of one visitor over time and gives
 * the session its own label, which can differ from the label of any single request and
 * is revised as more requests arrive. Pure and synchronous, like classify(): the server
 * groups events into sessions and calls this with their stored results.
 *
 * Request-level labels are not changed. The session label is stored next to them.
 */

export interface SessionEventInput {
  /** Milliseconds since the epoch. */
  timestamp: number;
  path: string;
  actorType: ActorType;
  verificationStatus: VerificationStatus;
  confidence: number;
  /** Per-class scores from evidence scoring, when it ran. */
  scores?: Partial<Record<ScoredClass, number>>;
  /** The event came from the browser sensor, so JavaScript ran. */
  ranJs: boolean;
  /** Keyboard, pointer or scroll events were counted on this page (sensor only). */
  interacted?: boolean;
  /**
   * Interaction could be measured on this page. The sensor counts it only when the site turned
   * behaviour signals on (DEC-005). With behaviour off it cannot tell a person who did nothing from
   * a person who was never measured. Missing means observed.
   */
  interactionObserved?: boolean;
  /** Mode of the declared agent that made the request (for example `search_index`), when it was one. */
  agentMode?: string | null;
  /** Network of the request IP: `datacenter`, `vpn_proxy`, `residential_or_mobile` or `unknown`. */
  networkType?: string | null;
}

/**
 * Reads what the session layer needs from a sensor event's signals. One rule for the dashboard and the
 * harness. Interaction is measurable when a behaviour-only field (mouse or scroll entropy) was sent. A
 * scripted pointer path is not counted as interaction, as in request scoring.
 */
export function sessionInteraction(signals: ClientTelemetrySignals | undefined): { interacted: boolean; interactionObserved: boolean } {
  if (!signals) return { interacted: false, interactionObserved: false };
  const observed = typeof signals.mouseEntropy === 'number' || typeof signals.scrollEntropy === 'number';
  return {
    interacted: Number(signals.interactionCount || 0) > 2 && !hasScriptedPointer(signals),
    interactionObserved: observed,
  };
}

export interface SessionOptions {
  /** The site has the browser sensor installed, so a browser that runs JS would send sensor events. */
  siteHasSensor?: boolean;
  /**
   * Time of judgment, in milliseconds since the epoch. A page view with no sensor beacon counts only
   * once NO_BEACON_DELAY_MS has passed since it. Defaults to the time of the latest event, so a session
   * judged when its last request arrives only sees the delay on its earlier page views. The dashboard
   * judges quiet sessions again later (DEC-046).
   */
  now?: number;
}

export type SessionEvidenceCode =
  | 'robots_txt'
  | 'metronomic_timing'
  | 'fast_page_rate'
  | 'no_js_with_sensor'
  | 'interaction_across_pages'
  | 'js_without_interaction'
  | 'wide_crawl'
  | 'no_beacon_hosted';

export interface SessionFeatures {
  events: number;
  /** Requests grouped into page views (same path within PAGE_VIEW_MS). */
  pageViews: number;
  distinctPaths: number;
  jsPageViews: number;
  interactedPageViews: number;
  /** Page views with JavaScript where interaction could be measured. */
  observedJsPageViews: number;
  robotsTxt: boolean;
  /** Median gap between page views, in seconds. */
  medianGapSec?: number;
  /** Coefficient of variation of the gaps (low means machine-regular). */
  gapVariation?: number;
  durationSec: number;
  /** Start of the first page view, in milliseconds since the epoch. */
  firstViewAt?: number;
  /** Every page-view request came from a data centre or VPN/proxy network. */
  hostedNetwork: boolean;
  /** Every page-view request has a browser label or none (not a declared crawler, agent or script client). */
  undeclared: boolean;
}

export interface SessionResult {
  actorType: ActorType;
  /** Heuristic, capped at SESSION_CONFIDENCE_CAP unless a request was verified. */
  confidence: number;
  scores: Record<ScoredClass, number>;
  /** verified_request: a verified request decided it. session_evidence: request scores plus session evidence. */
  decidedBy: 'verified_request' | 'session_evidence';
  evidence: string[];
  features: SessionFeatures;
}

/** Requests for the same path within this window count as one page view (middleware and sensor events of one load). */
export const PAGE_VIEW_MS = 10_000;
/** Session evidence is heuristic, so a session label without a verified request is never more confident than this. */
export const SESSION_CONFIDENCE_CAP = 0.85;
/**
 * How long after a page view its sensor beacon must have arrived. The sensor sends about 2 seconds
 * after load (on pagehide when that comes first); 30 seconds leaves room for slow phones and queues.
 */
export const NO_BEACON_DELAY_MS = 30_000;
/** Most recent events considered for one session. */
export const SESSION_EVENT_LIMIT = 200;

/** Weights in the same units as request evidence (scoring/evidence.ts). */
const WEIGHTS: Record<SessionEvidenceCode, Partial<Record<ScoredClass, number>>> = {
  robots_txt: { ai_crawler: 1.5, search_crawler: 1.5, automation_tool: 0.5, human_browser: -2 },
  metronomic_timing: { automation_tool: 1.5, ai_crawler: 1, search_crawler: 1, ai_agent: 0.5, human_browser: -1.5 },
  fast_page_rate: { automation_tool: 1, ai_crawler: 1, search_crawler: 0.5, ai_agent: 0.5, human_browser: -1.5 },
  no_js_with_sensor: { ai_crawler: 1, automation_tool: 1, search_crawler: 0.5, ai_agent: 0.5, human_browser: -2 },
  interaction_across_pages: { human_browser: 2, ai_agent: -0.5, automation_tool: -1 },
  js_without_interaction: { ai_agent: 1.5, automation_tool: 1, human_browser: -1.5 },
  wide_crawl: { ai_crawler: 1, search_crawler: 1, human_browser: -1 },
  // A browser User-Agent on a hosting network that never ran the page script on a site with the sensor:
  // a fetch tool that sends a browser User-Agent (run 2: every TinyFish fetch, DEC-046)
  no_beacon_hosted: { automation_tool: 1.5, ai_crawler: 0.5, ai_agent: 0.5, human_browser: -2 },
};

const FLOOR = 0.01;

/** Crawl evidence that also supports ai_agent for a session of declared search indexer requests. */
const INDEXER_CRAWL_CODES: readonly SessionEvidenceCode[] = ['robots_txt', 'wide_crawl'];

export function describeSession(events: readonly SessionEventInput[]): SessionFeatures {
  const sorted = [...events].sort((a, b) => a.timestamp - b.timestamp);
  const views: Array<{ path: string; start: number; js: boolean; interacted: boolean; observed: boolean }> = [];
  const lastByPath = new Map<string, (typeof views)[number]>();
  let robotsTxt = false;
  let hosted = 0;
  let pageEvents = 0;
  let declared = false;
  for (const e of sorted) {
    if (e.path === '/robots.txt') {
      robotsTxt = true;
      continue;
    }
    pageEvents++;
    if (e.networkType === 'datacenter' || e.networkType === 'vpn_proxy') hosted++;
    if (!UNDECLARED_LABELS.includes(e.actorType) || e.agentMode) declared = true;
    const prev = lastByPath.get(e.path);
    if (prev && e.timestamp - prev.start <= PAGE_VIEW_MS) {
      prev.js = prev.js || e.ranJs;
      prev.interacted = prev.interacted || !!e.interacted;
      prev.observed = prev.observed || (e.ranJs && e.interactionObserved !== false);
      continue;
    }
    const view = { path: e.path, start: e.timestamp, js: e.ranJs, interacted: !!e.interacted, observed: e.ranJs && e.interactionObserved !== false };
    views.push(view);
    lastByPath.set(e.path, view);
  }

  const gaps: number[] = [];
  for (let i = 1; i < views.length; i++) gaps.push((views[i].start - views[i - 1].start) / 1000);
  const features: SessionFeatures = {
    events: events.length,
    pageViews: views.length,
    distinctPaths: new Set(views.map((v) => v.path)).size,
    jsPageViews: views.filter((v) => v.js).length,
    interactedPageViews: views.filter((v) => v.interacted).length,
    observedJsPageViews: views.filter((v) => v.js && v.observed).length,
    robotsTxt,
    durationSec: sorted.length ? (sorted[sorted.length - 1].timestamp - sorted[0].timestamp) / 1000 : 0,
    firstViewAt: views[0]?.start,
    hostedNetwork: pageEvents > 0 && hosted === pageEvents,
    undeclared: pageEvents > 0 && !declared,
  };
  if (gaps.length) {
    const s = [...gaps].sort((a, b) => a - b);
    features.medianGapSec = round(s[Math.floor(s.length / 2)]);
    const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    const sd = Math.sqrt(gaps.reduce((a, b) => a + (b - mean) ** 2, 0) / gaps.length);
    features.gapVariation = mean > 0 ? round(sd / mean) : 0;
  }
  return features;
}

/** Request labels a fetch tool with a browser User-Agent gets: not a declared crawler or agent. */
const UNDECLARED_LABELS: readonly ActorType[] = ['human_browser', 'unknown', 'automation_tool'];

function sessionEvidence(f: SessionFeatures, opts: SessionOptions, now: number): SessionEvidenceCode[] {
  const out: SessionEvidenceCode[] = [];
  if (f.robotsTxt) out.push('robots_txt');
  if (f.pageViews >= 5 && f.gapVariation !== undefined && f.gapVariation < 0.2) out.push('metronomic_timing');
  if (f.pageViews >= 5 && f.medianGapSec !== undefined && f.medianGapSec < 1.5) out.push('fast_page_rate');
  if (opts.siteHasSensor && f.pageViews >= 3 && f.jsPageViews === 0) out.push('no_js_with_sensor');
  // Hosting networks only: a person with the script blocked looks the same, and is far more common at home
  if (
    opts.siteHasSensor &&
    f.jsPageViews === 0 &&
    f.hostedNetwork &&
    f.undeclared &&
    f.firstViewAt !== undefined &&
    now - f.firstViewAt >= NO_BEACON_DELAY_MS
  )
    out.push('no_beacon_hosted');
  if (f.interactedPageViews >= 2) out.push('interaction_across_pages');
  // Needs interaction to be measurable: with behaviour signals off every visitor looks idle
  if (f.observedJsPageViews >= 3 && f.interactedPageViews === 0) out.push('js_without_interaction');
  if (f.pageViews >= 10 && f.jsPageViews === 0 && f.distinctPaths / f.pageViews >= 0.9) out.push('wide_crawl');
  return out;
}

/** The per-class distribution a request contributes: its scores, or its label and confidence. */
function requestDistribution(e: SessionEventInput): Record<ScoredClass, number> {
  const out = {} as Record<ScoredClass, number>;
  if (e.scores && SCORED_CLASSES.some((c) => (e.scores![c] || 0) > 0)) {
    for (const c of SCORED_CLASSES) out[c] = Math.max(e.scores[c] || 0, FLOOR);
    return out;
  }
  if (e.actorType === 'unknown') {
    for (const c of SCORED_CLASSES) out[c] = 1 / SCORED_CLASSES.length;
    return out;
  }
  const conf = Math.min(Math.max(e.confidence, 0.2), 0.99);
  for (const c of SCORED_CLASSES) out[c] = c === e.actorType ? conf : Math.max((1 - conf) / (SCORED_CLASSES.length - 1), FLOOR);
  return out;
}

/**
 * Labels a session from its requests.
 * 1. A verified request (vendor IP range, reverse DNS, signature) decides: hard evidence wins.
 * 2. Otherwise the requests' scores are averaged in log space, session evidence is added,
 *    and the result goes through the same threshold and margin as a single request.
 */
export function classifySession(events: readonly SessionEventInput[], opts: SessionOptions = {}): SessionResult {
  const recent = events.length > SESSION_EVENT_LIMIT ? [...events].sort((a, b) => a.timestamp - b.timestamp).slice(-SESSION_EVENT_LIMIT) : [...events];
  const features = describeSession(recent);

  const verified = recent.filter((e) => e.verificationStatus === 'verified' && e.actorType !== 'unknown');
  if (verified.length) {
    const best = verified.reduce((a, b) => (b.confidence > a.confidence ? b : a));
    const scores = {} as Record<ScoredClass, number>;
    for (const c of SCORED_CLASSES) scores[c] = c === best.actorType ? 1 : 0;
    return {
      actorType: best.actorType,
      confidence: round(best.confidence),
      scores,
      decidedBy: 'verified_request',
      evidence: [`verified_request:${best.actorType}`, `requests:${recent.length}`],
      features,
    };
  }

  const logit = {} as Record<ScoredClass, number>;
  for (const c of SCORED_CLASSES) logit[c] = 0;
  const views = recent.filter((e) => e.path !== '/robots.txt');
  const contributing = views.length ? views : recent;
  for (const e of contributing) {
    const d = requestDistribution(e);
    for (const c of SCORED_CLASSES) logit[c] += Math.log(d[c]) / Math.max(contributing.length, 1);
  }
  const latest = recent.reduce((m, e) => Math.max(m, e.timestamp), 0);
  const codes = sessionEvidence(features, opts, opts.now ?? latest);
  // Search indexers are labelled ai_agent (DEC-013), but they fetch robots.txt and crawl wide like any crawler,
  // so for a session made only of declared indexer requests that evidence supports ai_agent too (DEC-026)
  const indexer = contributing.length > 0 && contributing.every((e) => e.agentMode === 'search_index');
  for (const code of codes) {
    const weights = indexer && INDEXER_CRAWL_CODES.includes(code) ? { ...WEIGHTS[code], ai_agent: WEIGHTS[code].ai_crawler } : WEIGHTS[code];
    for (const [c, w] of Object.entries(weights) as Array<[ScoredClass, number]>) logit[c] += w;
  }

  const max = Math.max(...SCORED_CLASSES.map((c) => logit[c]));
  let sum = 0;
  const scores = {} as Record<ScoredClass, number>;
  for (const c of SCORED_CLASSES) {
    scores[c] = Math.exp(logit[c] - max);
    sum += scores[c];
  }
  for (const c of SCORED_CLASSES) scores[c] = round(scores[c] / sum);
  const ranked = [...SCORED_CLASSES].sort((a, b) => scores[b] - scores[a]);
  const [top, second] = ranked;
  const decisive = scores[top] >= LABEL_THRESHOLD && scores[top] - scores[second] >= LABEL_MARGIN;
  // A request label below the 0.60 minimum (a declared agent that is not verified, 0.55) was already
  // accepted by the fast path. The session keeps it when every page view carries that same label and it
  // still leads the session scores by the margin. Session evidence may have fired. It just did not move
  // the top class off the label. The confidence is the lower of the requests' and the session's own score.
  const kept = decisive ? undefined : keptRequestLabel(contributing, top, scores[top], scores[top] - scores[second]);

  const evidence = [
    ...codes.map((c) => `session:${c}`),
    `requests:${recent.length}`,
    `page_views:${features.pageViews}`,
    ...(features.medianGapSec !== undefined ? [`median_gap_sec:${features.medianGapSec}`] : []),
    ...(kept ? ['session:request_label_kept'] : []),
  ];
  return {
    actorType: decisive ? top : kept ? kept.actorType : 'unknown',
    confidence: decisive ? round(Math.min(scores[top], SESSION_CONFIDENCE_CAP)) : kept ? kept.confidence : round(Math.min(scores[top], 0.5)),
    scores,
    decidedBy: 'session_evidence',
    evidence,
    features,
  };
}

/**
 * The label every page view carries, when that label is below the session minimum only because the
 * request's own confidence is. Returns nothing when the views disagree, when any has scores (evidence
 * scoring already applied the threshold to those), or when the label is not the top session class by the margin.
 */
function keptRequestLabel(events: readonly SessionEventInput[], top: ScoredClass, topScore: number, margin: number): { actorType: ActorType; confidence: number } | undefined {
  if (!events.length || margin < LABEL_MARGIN) return undefined;
  const label = events[0].actorType;
  if (label === 'unknown' || label !== top) return undefined;
  if (!events.every((e) => e.actorType === label && !(e.scores && SCORED_CLASSES.some((c) => (e.scores![c] || 0) > 0)))) return undefined;
  return { actorType: label, confidence: round(Math.min(...events.map((e) => e.confidence), topScore, SESSION_CONFIDENCE_CAP)) };
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}
