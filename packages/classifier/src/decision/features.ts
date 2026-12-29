import type { RequestMetadata } from '../types';
import type { KnownFacts } from '../facts/known-facts';
import { readHeader, FORWARDED_VISITOR_HEADERS } from '../headers';
import { EDGE_HEADER_NAMES } from '../edge';
import { describeClientEnvironment } from '../client-environment';
import { collectEvidence, isBrowserUa } from '../scoring/evidence';

/**
 * Decision-model input (Layer 4). One function builds the numeric features and the text
 * state for both training (the harness pilot export) and runtime (the dashboard server), so
 * a model reads in production exactly what it was trained on.
 *
 * Nothing that identifies a visitor or a test cell is a feature: not the IP, the AS number, the
 * reverse DNS name, the path, the Host header or any id. Network type, referral and behaviour
 * signals are features, but they are tagged, because on harness data they give the label away
 * (DEC-017, DEC-018). A model file lists the features it uses. The rest are ignored.
 */

/** Evidence ids that come from a vendor's published IP ranges or a verified identity. They are hard evidence, not model input. */
export const HARD_EVIDENCE_PREFIXES = ['ai_vendor_ip', 'search_vendor_ip', 'verified_cidr', 'verified_list', 'matched_rule', 'rdns_verified'];

/** Evidence ids that depend on the network lookup. */
export const NETWORK_EVIDENCE_PREFIXES = ['ip_datacenter_network', 'ip_vpn_or_proxy_network', 'ip_residential_or_mobile_network'];

/** Evidence ids that come from opt-in behaviour signals (DEC-005). */
export const BEHAVIOR_EVIDENCE_PREFIXES = [
  'human_interaction_biometrics_detected',
  'software_rasterizer_detected',
  'keyboard_or_touch_interaction',
  'pointer_path_scripted',
  'click_without_pointer_path',
];

/** Referral evidence. Recorded without weight by the classifier, because an agent can arrive from an AI answer too. */
export const REFERRAL_EVIDENCE_PREFIXES = ['referred_by_ai_answer'];

const OS_VALUES = ['windows', 'macos', 'linux', 'android', 'ios', 'other'];
const BROWSER_VALUES = ['chrome', 'edge', 'safari', 'firefox', 'other'];
const REFERRAL_VALUES = ['ai_answer', 'search', 'social', 'direct', 'other'];
const NETWORK_VALUES = ['datacenter', 'vpn_proxy', 'residential_or_mobile', 'unknown'];

/** Headers left out of the text state: Host names the site, Referer is a referral, the rest are credentials. */
const STATE_DROP_HEADERS = new Set(['host', 'referer', 'cookie', 'authorization']);

/** What a decision model that reads text is shown. Only `base` inputs: no network, referral or behaviour signal. */
export interface DecisionState {
  user_agent: string;
  headers: Record<string, string>;
  /** Default sensor fields, or null when no JavaScript ran. */
  sensor: { webdriver: boolean; chrome_object: boolean; plugins: boolean; screen_consistent: boolean } | null;
  /** Evidence ids from the classifier that are not network, behaviour, referral or hard evidence. */
  signals: string[];
}

export interface DecisionInput {
  /** Feature values by name. Booleans are 0 or 1. Missing features read as 0. */
  features: Record<string, number>;
  networkFeatures: string[];
  behaviorFeatures: string[];
  referralFeatures: string[];
  state: DecisionState;
  /** True when hard evidence (a verified identity or a vendor IP range) is present. */
  hardEvidence: boolean;
}

export interface DecisionInputOptions {
  /** Network type from the lookup ('data centre', 'vpn_proxy', 'residential_or_mobile', 'unknown'). */
  networkType?: string;
  /**
   * The plugin flag as the sensor sent it. The harness ablation can change the parsed value;
   * the trees read the sent one. Defaults to meta.clientSignals.hasPlugins.
   */
  rawHasPlugins?: boolean;
}

const flag = (v: unknown) => (v ? 1 : 0);

export function buildDecisionInput(meta: RequestMetadata, facts: KnownFacts, opts: DecisionInputOptions = {}): DecisionInput {
  const ua = meta.userAgent || '';
  const env = describeClientEnvironment(ua, meta.headers, facts);
  const evidence = collectEvidence(meta, ua, facts, env);

  const features: Record<string, number> = {};
  const networkFeatures: string[] = [];
  const behaviorFeatures: string[] = [];
  const referralFeatures: string[] = [];
  let hardEvidence = false;

  for (const item of evidence) {
    if (HARD_EVIDENCE_PREFIXES.some((p) => item.id.startsWith(p))) {
      hardEvidence = true;
      continue;
    }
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
    features.cs_plugins = flag(opts.rawHasPlugins !== undefined ? opts.rawHasPlugins : cs.hasPlugins);
    features.cs_screen_consistent = flag(cs.screenConsistency);
    features.cs_software_renderer = flag(!!cs.webglRenderer && /swiftshader|llvmpipe|softpipe/i.test(cs.webglRenderer));
    features.cs_navigator_consistent = cs.navigatorConsistency === undefined ? 1 : flag(cs.navigatorConsistency);
    features.cs_languages_present = cs.languagesPresent === undefined ? 1 : flag(cs.languagesPresent);
    features.cs_window_consistent = cs.windowConsistency === undefined ? 1 : flag(cs.windowConsistency);
    features.cs_js_timing_ms = Math.min(Math.max(0, cs.jsTimingMs || 0), 50);
    features.cs_pointer_straightness = Math.max(0, cs.pointerStraightness || 0);
    features.cs_pointer_speed_cv = Math.min(Math.max(0, cs.pointerSpeedCv || 0), 5);
    features.cs_click_without_pointer = flag(cs.clickWithoutPointer);
    features.cs_interaction_count = Math.min(Math.max(0, cs.interactionCount || 0), 50);
    features.cs_mouse_entropy = Math.max(0, cs.mouseEntropy || 0);
    features.cs_scroll_entropy = Math.max(0, cs.scrollEntropy || 0);
    features.cs_dwell_s = Math.min(Math.max(0, cs.dwellTimeMs || 0) / 1000, 120);
    behaviorFeatures.push(
      'cs_software_renderer',
      'cs_pointer_straightness',
      'cs_pointer_speed_cv',
      'cs_click_without_pointer',
      'cs_interaction_count',
      'cs_mouse_entropy',
      'cs_scroll_entropy',
      'cs_dwell_s'
    );
  }

  const net = opts.networkType || 'unknown';
  for (const t of NETWORK_VALUES) {
    const name = `net_${t}`;
    features[name] = flag(net === t);
    networkFeatures.push(name);
  }

  const allowedHeaders = new Set<string>(
    FORWARDED_VISITOR_HEADERS.filter((name) => !STATE_DROP_HEADERS.has(name) && !(EDGE_HEADER_NAMES as readonly string[]).includes(name))
  );
  const headers: Record<string, string> = {};
  for (const k of Object.keys(meta.headers || {}).sort()) {
    const lower = k.toLowerCase();
    if (!allowedHeaders.has(lower)) continue;
    const v = readHeader(meta.headers, k);
    if (v) headers[lower] = v;
  }
  const excluded = new Set([...networkFeatures, ...behaviorFeatures, ...referralFeatures]);
  const state: DecisionState = {
    user_agent: ua,
    headers,
    sensor: cs
      ? { webdriver: !!cs.webdriver, chrome_object: !!cs.hasChromeObject, plugins: !!cs.hasPlugins, screen_consistent: !!cs.screenConsistency }
      : null,
    signals: Object.keys(features)
      .filter((n) => n.startsWith('ev_') && !excluded.has(n))
      .map((n) => n.slice(3))
      .sort(),
  };

  return { features, networkFeatures, behaviorFeatures, referralFeatures, state, hardEvidence };
}
