import { writeFileSync, mkdirSync } from 'node:fs';
import { applyAblation } from './ablation';
import { dirname } from 'node:path';
import {
  ClientTelemetrySignals,
  KnownFacts,
  NetworkEvidence,
  RequestMetadata,
  collectEvidence,
  describeClientEnvironment,
  detectReferral,
  getDefaultKnownFacts,
  isBrowserUa,
  readHeader,
} from '@trafficpulse/classifier';
import type { HarnessRecord, Prediction } from './dataset';

/**
 * Feature export for the decision-model pilot (README Phase 2, item 7).
 *
 * Every record is turned into one row per view: what the middleware saw, what the browser
 * sensor saw, and both together. Rows hold the true label, the classifier's answer for
 * the same view (the baseline), and numeric features for the learned models.
 *
 * Features are built with the classifier's own evidence code, so the learned model and
 * the hand-set weights read the same inputs. Nothing that identifies a cell is a feature: not
 * the IP, the AS number, the reverse DNS name, the path, run, cell or visit ids, the Host
 * header, the profile basis or the provenance, and not the User-Agent length, header count or
 * viewport size, which only mirror how the harness builds each profile. Network type,
 * referral and behavior signals are features, but they are tagged so results can be reported
 * without them.
 */

export const PILOT_SCHEMA = 'trafficpulse.pilot.row/1';

export type PilotView = 'middleware' | 'sensor' | 'combined';
export const PILOT_VIEWS: readonly PilotView[] = ['middleware', 'sensor', 'combined'];

/** Evidence ids that come from a vendor's published IP ranges. They are hard evidence, not model input. */
const HARD_EVIDENCE_PREFIXES = ['ai_vendor_ip', 'search_vendor_ip', 'verified_cidr', 'verified_list', 'matched_rule', 'rdns_verified'];

/** Evidence ids that depend on the network lookup. Used to build the `no_network` feature set. */
const NETWORK_EVIDENCE_PREFIXES = ['ip_datacenter_network', 'ip_vpn_or_proxy_network', 'ip_residential_or_mobile_network'];

/**
 * Evidence ids and sensor fields that come from behavior signals. The tracker only sends mouse,
 * scroll and WebGL fields when the site turns behavior on (DEC-005), and the harness builds
 * them from the profile: a human cell gets pointer movement and a long dwell, an agent cell
 * gets none. A model that reads them learns the harness, so they form their own feature group.
 */
const BEHAVIOR_EVIDENCE_PREFIXES = ['human_interaction_biometrics_detected', 'software_rasterizer_detected', 'keyboard_or_touch_interaction', 'pointer_path_scripted', 'click_without_pointer_path'];

/**
 * Referral features. The classifier records a referral without weighting it, because an AI
 * agent can arrive from an AI answer too. The harness has no agent cell with an AI, search or
 * social referrer, so in this data any referral means a person by construction.
 */
const REFERRAL_EVIDENCE_PREFIXES = ['referred_by_ai_answer'];

const OS_VALUES = ['windows', 'macos', 'linux', 'android', 'ios', 'other'];
const BROWSER_VALUES = ['chrome', 'edge', 'safari', 'firefox', 'other'];
const REFERRAL_VALUES = ['ai_answer', 'search', 'social', 'direct', 'other'];

export interface PilotState {
  user_agent: string;
  headers: Record<string, string>;
  /** Default sensor fields, or null when no JavaScript ran. */
  sensor: { webdriver: boolean; chrome_object: boolean; plugins: boolean; screen_consistent: boolean } | null;
  /** Evidence ids from the classifier that are not network, behavior, referral or hard evidence. */
  signals: string[];
}

/** Headers left out of the state: the Host header names the test site, a Referer is a referral. */
const STATE_DROP_HEADERS = new Set(['host', 'referer', 'cookie', 'authorization']);

export interface PilotRow {
  schema: typeof PILOT_SCHEMA;
  view: PilotView;
  /** Group used to hold data out: whole vendors, or whole control groups. Never random events. */
  group: string;
  runId: string;
  cellId: string;
  visitId: string;
  provenance: string;
  /** Driven-browser rows: plain or stealth. Absent for other provenances. */
  browserVariant?: string;
  label: { actorType: string; mode: string; platform: string; vendor: string };
  /** The classifier's answer for this view. */
  baseline: {
    actorType: string;
    confidence: number;
    decidedBy: string;
    scores?: Record<string, number>;
    /** True when a verified identity or a vendor-range IP settled the answer (layers 1 to 3 closed it). */
    hard: boolean;
  };
  /** Feature values by name. Booleans are 0 or 1. */
  features: Record<string, number>;
  /** Names of the features that depend on the network lookup. */
  networkFeatures: string[];
  /** Names of the features that need opt-in behavior signals. */
  behaviorFeatures: string[];
  /** Names of the referral features (see REFERRAL_EVIDENCE_PREFIXES). */
  referralFeatures: string[];
  /**
   * What a decision model that reads text is shown: only the inputs of the `base` feature set.
   * No path, id, address, Host header, referrer, network type or behavior signal.
   */
  state: PilotState;
}

/** Group name for hold-out splits: a vendor, or a control group that cannot leak into a sibling cell. */
export function pilotGroup(r: HarnessRecord): string {
  if (r.label.vendor && r.label.vendor !== 'none') return `vendor:${r.label.vendor}`;
  if (r.label.mode === 'human_visit') return `human:${r.label.platform}`;
  // The undeclared crawler cells share a User-Agent and differ only by network, so they are held out together
  if (r.label.family === 'UndeclaredCrawler') return 'crawler:undeclared';
  // Agent controls: hold out one variant (referrer, cloud, scripted) on every platform at once
  if (r.label.mode === 'browser_agent') return `agentctl:${r.cellId.split('.').pop()}`;
  return `cell:${r.cellId}`;
}

function viewMetadata(r: HarnessRecord, view: PilotView, includeNet: boolean): { meta: RequestMetadata; payload: Record<string, any>; rawSignals?: ClientTelemetrySignals } | null {
  const mw = r.tiers.middleware;
  const sensor = r.tiers.browser_sensor;
  const net: NetworkEvidence = { networkType: (r.network.networkType as NetworkEvidence['networkType']) || 'unknown' };
  const facts: KnownFacts = getDefaultKnownFacts();
  let base: Omit<RequestMetadata, 'enrichment' | 'ip'>;
  let payload: Record<string, any>;
  if (view === 'middleware') {
    if (!mw) return null;
    payload = mw.payload;
    base = { userAgent: payload.userAgent || '', headers: payload.visitorHeaders };
  } else if (view === 'sensor') {
    if (!sensor) return null;
    payload = sensor.payload;
    base = { userAgent: payload.userAgent || '', headers: sensor.transportHeaders, clientSignals: payload.clientSignals };
  } else {
    if (!mw || !sensor) return null;
    payload = mw.payload;
    base = { userAgent: payload.userAgent || '', headers: payload.visitorHeaders, clientSignals: sensor.payload.clientSignals };
  }
  const appPackage = readHeader(base.headers, 'x-requested-with') || undefined;
  const referral = detectReferral({ referer: payload.referer, utmSource: payload.utmSource, appPackage }, facts);
  const meta: RequestMetadata = {
    ...base,
    clientSignals: applyAblation(base.clientSignals),
    // The IP is never passed: it would let the evidence code match vendor ranges, which is
    // hard evidence and handled outside the model.
    enrichment: { referral: { type: referral.type, source: referral.source }, ...(includeNet ? { network: net } : {}) },
  };
  return { meta, payload, rawSignals: base.clientSignals };
}

function baselineFor(r: HarnessRecord, view: PilotView): Prediction | undefined {
  if (view === 'middleware') return r.predictions.middleware;
  if (view === 'sensor') return r.predictions.browser_sensor;
  return r.predictions.combined;
}

function flag(v: boolean | undefined): number {
  return v ? 1 : 0;
}

/** Builds the rows of one record, one per view the record has. */
export function pilotRows(r: HarnessRecord): PilotRow[] {
  const rows: PilotRow[] = [];
  const facts = getDefaultKnownFacts();
  for (const view of PILOT_VIEWS) {
    const baseline = baselineFor(r, view);
    const withNet = viewMetadata(r, view, true);
    if (!baseline || !withNet) continue;
    const { meta, payload, rawSignals } = withNet;
    const ua = meta.userAgent;
    const env = describeClientEnvironment(ua, meta.headers, facts);
    const evidence = collectEvidence(meta, ua, facts, env);

    const features: Record<string, number> = {};
    const networkFeatures: string[] = [];
    const behaviorFeatures: string[] = [];
    const referralFeatures: string[] = [];

    for (const item of evidence) {
      if (HARD_EVIDENCE_PREFIXES.some((p) => item.id.startsWith(p))) continue;
      const name = `ev_${item.id}`;
      features[name] = 1;
      if (NETWORK_EVIDENCE_PREFIXES.some((p) => item.id.startsWith(p))) networkFeatures.push(name);
      if (BEHAVIOR_EVIDENCE_PREFIXES.some((p) => item.id.startsWith(p))) behaviorFeatures.push(name);
      if (REFERRAL_EVIDENCE_PREFIXES.some((p) => item.id.startsWith(p))) referralFeatures.push(name);
    }

    const h = (n: string) => readHeader(meta.headers, n);
    features.ua_is_browser = flag(isBrowserUa(ua));
    features.ua_mozilla = flag(ua.includes('Mozilla/'));
    features.hdr_accept_language = flag(!!h('accept-language'));
    features.hdr_sec_ch_ua = flag(!!h('sec-ch-ua'));
    features.hdr_sec_fetch = flag(!!h('sec-fetch-site') || !!h('sec-fetch-mode'));
    features.hdr_accept_wildcard = flag(h('accept') === '*/*');
    features.hdr_from = flag(!!h('from'));
    features.hdr_x_requested_with = flag(!!h('x-requested-with'));

    features.env_mobile = flag(env.mobile);
    features.env_in_app = flag(env.inApp);
    features.env_mismatches = env.mismatches.length;
    for (const os of OS_VALUES) features[`env_os_${os}`] = flag((OS_VALUES.includes(env.os) ? env.os : 'other') === os);
    for (const b of BROWSER_VALUES) features[`env_browser_${b}`] = flag((BROWSER_VALUES.includes(env.browser) ? env.browser : 'other') === b);

    const refType = meta.enrichment?.referral?.type || 'direct';
    for (const t of REFERRAL_VALUES) {
      features[`referral_${t}`] = flag(refType === t);
      referralFeatures.push(`referral_${t}`);
    }

    const cs = meta.clientSignals;
    features.runs_js = flag(!!cs);
    if (cs) {
      features.cs_webdriver = flag(cs.webdriver);
      features.cs_chrome_object = flag(cs.hasChromeObject);
      // From the sent value: the ablation reports plugins as present to switch off the new evidence
      // check, but the trees used this field before the change too
      features.cs_plugins = flag(rawSignals?.hasPlugins);
      features.cs_screen_consistent = flag(cs.screenConsistency);
      features.cs_software_renderer = flag(!!cs.webglRenderer && /swiftshader|llvmpipe|softpipe/i.test(cs.webglRenderer));
      features.cs_navigator_consistent = cs.navigatorConsistency === undefined ? 1 : flag(cs.navigatorConsistency);
      features.cs_languages_present = cs.languagesPresent === undefined ? 1 : flag(cs.languagesPresent);
      features.cs_window_consistent = cs.windowConsistency === undefined ? 1 : flag(cs.windowConsistency);
      features.cs_js_timing_ms = Math.min(cs.jsTimingMs || 0, 50);
      features.cs_pointer_straightness = cs.pointerStraightness || 0;
      features.cs_pointer_speed_cv = Math.min(cs.pointerSpeedCv || 0, 5);
      features.cs_click_without_pointer = flag(cs.clickWithoutPointer);
      features.cs_interaction_count = Math.min(cs.interactionCount || 0, 50);
      features.cs_mouse_entropy = cs.mouseEntropy || 0;
      features.cs_scroll_entropy = cs.scrollEntropy || 0;
      features.cs_dwell_s = Math.min((cs.dwellTimeMs || 0) / 1000, 120);
      behaviorFeatures.push('cs_software_renderer', 'cs_pointer_straightness', 'cs_pointer_speed_cv', 'cs_click_without_pointer', 'cs_interaction_count', 'cs_mouse_entropy', 'cs_scroll_entropy', 'cs_dwell_s');
    }

    // Network type is the one lookup result used directly. It is also in the classifier's own
    // evidence, and the harness assigns it per profile, so results are also reported without it.
    for (const t of ['datacenter', 'vpn_proxy', 'residential_or_mobile', 'unknown']) {
      const name = `net_${t}`;
      features[name] = flag((r.network.networkType || 'unknown') === t);
      networkFeatures.push(name);
    }
    void payload;

    const headers: Record<string, string> = {};
    for (const k of Object.keys(meta.headers || {}).sort()) {
      const v = readHeader(meta.headers, k);
      if (v && !STATE_DROP_HEADERS.has(k.toLowerCase())) headers[k.toLowerCase()] = v;
    }
    const excluded = new Set([...networkFeatures, ...behaviorFeatures, ...referralFeatures]);
    const state: PilotState = {
      user_agent: ua,
      headers,
      sensor: cs ? { webdriver: !!cs.webdriver, chrome_object: !!cs.hasChromeObject, plugins: !!cs.hasPlugins, screen_consistent: !!cs.screenConsistency } : null,
      signals: Object.keys(features)
        .filter((n) => n.startsWith('ev_') && !excluded.has(n))
        .map((n) => n.slice(3))
        .sort(),
    };

    const hard = baseline.decidedBy === 'fast_path' || baseline.evidence.some((e) => HARD_EVIDENCE_PREFIXES.some((p) => e.startsWith(p)));
    rows.push({
      schema: PILOT_SCHEMA,
      view,
      group: pilotGroup(r),
      runId: r.runId,
      cellId: r.cellId,
      visitId: r.visitId,
      provenance: r.provenance,
      ...(r.browser ? { browserVariant: r.browser.variant } : {}),
      label: { actorType: r.label.actorType, mode: r.label.mode, platform: r.label.platform, vendor: r.label.vendor },
      baseline: {
        actorType: baseline.actorType,
        confidence: baseline.confidence,
        decidedBy: baseline.decidedBy || 'unknown',
        scores: baseline.scores,
        hard,
      },
      features,
      networkFeatures,
      behaviorFeatures,
      referralFeatures,
      state,
    });
  }
  return rows;
}

export function writePilotRows(path: string, rows: PilotRow[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}
