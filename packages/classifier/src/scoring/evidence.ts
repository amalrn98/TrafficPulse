import { ActorFamily, ClientTelemetrySignals, ReasonCode, REASON_CODES, RequestMetadata, ScoredClass } from '../types';
import { KnownFacts } from '../facts/known-facts';
import { readHeader } from '../headers';
import { ClientEnvironment, describeClientEnvironment } from '../client-environment';

/**
 * One piece of evidence. Each item adds weight (in log-odds points) to one or more
 * classes. Negative weight counts against a class. No single item decides the result,
 * except the hard evidence handled by the fast path in classifier.ts.
 */
export interface EvidenceItem {
  /** Stable id written to the evidence list, e.g. "ip_datacenter_asn". */
  id: string;
  reasonCode?: ReasonCode;
  weights: Partial<Record<ScoredClass, number>>;
  /** Optional detail for the evidence list, e.g. the ASN or the mismatching header. */
  detail?: string;
  /** Actor name to use if this item is the strongest support for the winning class. */
  actorName?: string;
  /** Actor family hint for the winning class. */
  actorFamily?: ActorFamily;
}

/**
 * Starting scores before any evidence. Crawler classes start low because undeclared
 * crawlers are only recognised through network evidence.
 */
export const PRIOR: Record<ScoredClass, number> = {
  human_browser: 0.5,
  ai_agent: -0.5,
  automation_tool: 0,
  ai_crawler: -2.5,
  search_crawler: -2.5,
};

/**
 * The weight table. Kept in one place so it can be tuned, and later replaced by the
 * Layer 4 decision model trained on labelled traffic. Values are heuristic.
 */
export const WEIGHTS = {
  browserUa: { human_browser: 1.0, ai_agent: 0.5, automation_tool: 0.3 },
  nonBrowserUa: { human_browser: -3.0, automation_tool: 0.4, ai_agent: 0.4 },
  agentKeywordUa: { ai_agent: 2.5, human_browser: -2.0 },

  browserHeadersPresent: { human_browser: 0.5 },
  missingBrowserHeaders: { automation_tool: 2.5, ai_agent: 1.0, human_browser: -2.0 },
  clientHintsOnNonChromium: { automation_tool: 1.5, ai_agent: 0.5, human_browser: -1.0 },
  platformMismatch: { automation_tool: 1.5, ai_agent: 1.0, human_browser: -1.5 },
  mobileMismatch: { automation_tool: 1.0, ai_agent: 0.8, human_browser: -1.0 },
  versionMismatch: { automation_tool: 1.0, ai_agent: 0.8, human_browser: -1.0 },
  headlessBrand: { automation_tool: 3.0, ai_agent: 2.0, human_browser: -3.0 },
  inAppBrowser: { human_browser: 0.5, automation_tool: -0.3 },
  missingFetchMetadata: { automation_tool: 1.0, ai_agent: 0.5, human_browser: -0.5 },
  wildcardAccept: { automation_tool: 0.8, ai_agent: 0.4, human_browser: -0.3 },
  fromHeader: { ai_crawler: 1.0, search_crawler: 0.5, automation_tool: 0.5, human_browser: -1.0 },

  datacenterIp: { human_browser: -1.5, ai_agent: 1.2, automation_tool: 1.0, ai_crawler: 0.3 },
  vpnProxyIp: { human_browser: -0.3, ai_agent: 0.3, automation_tool: 0.3 },
  residentialIp: { human_browser: 0.5, automation_tool: -0.3, ai_agent: -0.2 },
  aiVendorIpBrowserUa: { ai_agent: 4.0, human_browser: -3.0 },
  aiVendorIpOtherUa: { ai_crawler: 3.0, ai_agent: 1.5, human_browser: -3.0 },
  searchVendorIp: { search_crawler: 3.0, human_browser: -2.0 },

  webdriver: { automation_tool: 3.0, ai_agent: 2.0, human_browser: -3.0 },
  softwareRasterizer: { automation_tool: 2.5, ai_agent: 1.5, human_browser: -2.0 },
  missingChromeObject: { automation_tool: 1.0, ai_agent: 0.5, human_browser: -0.5 },
  inconsistentScreen: { automation_tool: 0.8, ai_agent: 0.4, human_browser: -0.5 },
  humanInteraction: { human_browser: 3.0, ai_agent: -0.5, automation_tool: -1.0 },

  // Phase 2 item 8. Environment checks (booleans, on by default).
  navigatorTampered: { automation_tool: 2.0, ai_agent: 1.5, human_browser: -2.0 },
  noBrowserLanguages: { automation_tool: 1.5, ai_agent: 0.8, human_browser: -1.5 },
  inconsistentWindow: { automation_tool: 0.8, ai_agent: 0.5, human_browser: -0.6 },
  desktopChromeNoPlugins: { automation_tool: 0.8, ai_agent: 0.4, human_browser: -0.5 },
  // DEC-046. The User-Agent names a browser whose engine the page did not find (a Chromium driver with
  // a Firefox User-Agent, or the reverse). Below navigatorTampered: a few people use User-Agent switchers.
  uaEngineMismatch: { automation_tool: 1.5, ai_agent: 1.0, human_browser: -1.5 },
  // Phase 2 item 8. Behaviour checks (only present when behaviour is enabled, DEC-005).
  scriptedPointerPath: { ai_agent: 1.5, automation_tool: 1.0, human_browser: -2.0 },
  clickWithoutPointerPath: { ai_agent: 0.8, automation_tool: 0.8, human_browser: -1.0 },

  // Web Bot Auth. A verified signature is decided by the fast path. These cover the rest.
  signedAgentFailed: { automation_tool: 2.0, ai_agent: 1.0, human_browser: -2.5 },
  signedAgentUnlisted: { ai_agent: 1.5, automation_tool: 1.0, human_browser: -2.5 },
  signatureHeadersUnusable: { automation_tool: 1.0, ai_agent: 1.0, human_browser: -1.5 },
  keyboardInteraction: { human_browser: 1.0 },
} satisfies Record<string, Partial<Record<ScoredClass, number>>>;

/** Families whose published ranges belong to AI products rather than search engines. */
const AI_VENDOR_FAMILIES = new Set<ActorFamily>([
  'OpenAI', 'Anthropic', 'Perplexity', 'ByteDance', 'Cohere', 'CommonCrawl',
  'Mistral', 'Meta', 'xAI', 'DeepSeek', 'Alibaba', 'Moonshot', 'Baidu', 'Zhipu',
]);
const SEARCH_VENDOR_FAMILIES = new Set<ActorFamily>(['Google', 'Microsoft', 'Apple']);

const AGENT_UA_KEYWORDS = /\b(agent|assistant|operator|computer-use|computeruse)\b/i;

export function isBrowserUa(ua: string): boolean {
  if (!ua.includes('Mozilla/')) return false;
  if (/(Chrome\/|Safari\/|Firefox\/|Edg\/|Gecko\/)/.test(ua)) return true;
  // iOS in-app browsers (WKWebView) send no Safari/ token.
  return /\((?:iPhone|iPad|iPod);/.test(ua) && /AppleWebKit\/\d/.test(ua) && /Mobile\/\w+/.test(ua);
}

function isChromiumUa(ua: string): boolean {
  return /(Chrome\/|Chromium\/|Edg\/|OPR\/)/.test(ua);
}

/**
 * True when the pointer moves at an almost constant speed (variation 0.15 or less over five or
 * more samples), which a person rarely does. Needs the behaviour fields. Path straightness is
 * recorded but not used: a person's first aimed movement is often nearly straight.
 */
export function hasScriptedPointer(cs: ClientTelemetrySignals | undefined): boolean {
  return !!cs && cs.pointerSpeedCv !== undefined && cs.pointerSpeedCv <= 0.15;
}

/** True when the client signals show real interaction (pointer movement with variety, and not a scripted path). */
export function hasHumanInteraction(cs: ClientTelemetrySignals | undefined): boolean {
  return !!cs && (cs.interactionCount || 0) > 2 && (cs.mouseEntropy || 0) > 1.0 && !hasScriptedPointer(cs);
}

/**
 * Collects evidence from one request. Pure: no I/O. Network and reverse-DNS facts
 * arrive pre-computed in meta.enrichment.
 */
export function collectEvidence(meta: RequestMetadata, ua: string, facts: KnownFacts, env?: ClientEnvironment): EvidenceItem[] {
  const items: EvidenceItem[] = [];
  const browser = isBrowserUa(ua);
  const environment = env || describeClientEnvironment(ua, meta.headers, facts);

  // --- User-Agent shape ---
  if (browser) {
    items.push({ id: 'standard_browser_ua_tokens', weights: WEIGHTS.browserUa });
  } else {
    items.push({ id: 'non_browser_unrecognized_signature', reasonCode: REASON_CODES.UNKNOWN_CLIENT, weights: WEIGHTS.nonBrowserUa, actorName: 'Unrecognized-Client' });
  }
  if (AGENT_UA_KEYWORDS.test(ua)) {
    items.push({ id: 'agent_keyword_in_ua', weights: WEIGHTS.agentKeywordUa, actorName: 'Undeclared-Agent', actorFamily: 'AutonomousAgent' });
  }

  // --- Header consistency (only when headers were supplied) ---
  if (meta.headers) {
    const h = (n: string) => readHeader(meta.headers, n);
    const acceptLanguage = h('accept-language');
    const secChUa = h('sec-ch-ua');

    if (browser && ua.includes('Mozilla/5.0') && !acceptLanguage && !secChUa) {
      items.push({ id: 'missing_browser_headers_on_browser_ua', reasonCode: REASON_CODES.HEADER_ANOMALY, weights: WEIGHTS.missingBrowserHeaders, actorName: 'Spoofed-Browser-Scraper', actorFamily: 'GenericCrawler' });
    } else if (browser && acceptLanguage) {
      items.push({ id: 'browser_headers_present', weights: WEIGHTS.browserHeadersPresent });
    }

    if (browser && secChUa && !isChromiumUa(ua)) {
      items.push({ id: 'client_hints_on_non_chromium_ua', reasonCode: REASON_CODES.HEADER_INCONSISTENT, weights: WEIGHTS.clientHintsOnNonChromium, actorName: 'Spoofed-Browser-Scraper' });
    }

    if (browser) {
      const mm = environment.mismatches;
      if (mm.includes('platform')) {
        items.push({ id: 'platform_hint_mismatch', reasonCode: REASON_CODES.HEADER_INCONSISTENT, weights: WEIGHTS.platformMismatch, detail: `${environment.os}!=${environment.hintOs}`, actorName: 'Spoofed-Browser-Scraper' });
      }
      if (mm.includes('mobile')) {
        items.push({ id: 'mobile_hint_mismatch', reasonCode: REASON_CODES.HEADER_INCONSISTENT, weights: WEIGHTS.mobileMismatch, detail: `ua_mobile=${environment.mobile},hint_mobile=${environment.hintMobile}` });
      }
      if (mm.includes('version')) {
        items.push({ id: 'browser_version_hint_mismatch', reasonCode: REASON_CODES.HEADER_INCONSISTENT, weights: WEIGHTS.versionMismatch });
      }
      if (mm.includes('headless_brand')) {
        items.push({ id: 'headless_brand_in_client_hints', reasonCode: REASON_CODES.HEADLESS_CLIENT_HINT, weights: WEIGHTS.headlessBrand, actorName: 'Automated-Headless-Browser', actorFamily: 'HeadlessBrowser' });
      }
    }

    // Chromium sends client hints and fetch metadata together. Seeing one without the
    // other means the headers were assembled by hand. accept-encoding is required so
    // that payloads from older middleware (which did not forward sec-fetch-*) are not
    // mistaken for this.
    if (browser && secChUa && h('accept-encoding') && !h('sec-fetch-site') && !h('sec-fetch-mode')) {
      items.push({ id: 'client_hints_without_fetch_metadata', reasonCode: REASON_CODES.HEADER_INCONSISTENT, weights: WEIGHTS.missingFetchMetadata });
    }

    const accept = h('accept');
    if (browser && accept === '*/*' && h('sec-fetch-dest') === 'document') {
      items.push({ id: 'wildcard_accept_on_navigation', reasonCode: REASON_CODES.HEADER_INCONSISTENT, weights: WEIGHTS.wildcardAccept });
    }

    if (h('from')) {
      items.push({ id: 'from_header_present', weights: WEIGHTS.fromHeader, actorName: 'Undeclared-Crawler' });
    }
  }

  // --- In-app browser (recorded with a small weight: a person tapped a link in an app) ---
  if (browser && environment.inApp) {
    items.push({ id: 'in_app_browser', reasonCode: REASON_CODES.IN_APP_BROWSER, weights: WEIGHTS.inAppBrowser, detail: environment.app || environment.appPackage || environment.inAppBasis });
  }

  // --- Network ---
  const vendor = facts.vendorFamilyForIp(meta.ip);
  if (vendor && AI_VENDOR_FAMILIES.has(vendor.family)) {
    items.push(
      browser
        ? { id: 'ai_vendor_ip_with_browser_ua', reasonCode: REASON_CODES.AI_VENDOR_IP, weights: WEIGHTS.aiVendorIpBrowserUa, detail: `${vendor.family}:${vendor.matchedCidr}`, actorName: `${vendor.family}-Browser-Agent`, actorFamily: vendor.family }
        : { id: 'ai_vendor_ip_with_undeclared_ua', reasonCode: REASON_CODES.AI_VENDOR_IP, weights: WEIGHTS.aiVendorIpOtherUa, detail: `${vendor.family}:${vendor.matchedCidr}`, actorName: `${vendor.family}-Undeclared`, actorFamily: vendor.family }
    );
  } else if (vendor && SEARCH_VENDOR_FAMILIES.has(vendor.family)) {
    items.push({ id: 'search_vendor_ip_with_undeclared_ua', reasonCode: REASON_CODES.SEARCH_VENDOR_IP, weights: WEIGHTS.searchVendorIp, detail: `${vendor.family}:${vendor.matchedCidr}`, actorName: `${vendor.family}-Undeclared-Fetcher`, actorFamily: vendor.family });
  }

  const net = meta.enrichment?.network;
  if (net && !vendor) {
    const asn = net.asn !== undefined ? `AS${net.asn}` : undefined;
    if (net.networkType === 'datacenter') {
      items.push({ id: 'ip_datacenter_network', reasonCode: REASON_CODES.DATACENTER_IP, weights: WEIGHTS.datacenterIp, detail: asn });
    } else if (net.networkType === 'vpn_proxy') {
      items.push({ id: 'ip_vpn_or_proxy_network', reasonCode: REASON_CODES.VPN_PROXY_IP, weights: WEIGHTS.vpnProxyIp, detail: asn });
    } else if (net.networkType === 'residential_or_mobile') {
      items.push({ id: 'ip_residential_or_mobile_network', reasonCode: REASON_CODES.RESIDENTIAL_IP, weights: WEIGHTS.residentialIp, detail: asn });
    }
  }

  // --- Browser sensor ---
  const cs = meta.clientSignals;
  if (cs) {
    if (cs.webdriver === true) {
      items.push({ id: 'client_webdriver_active', reasonCode: REASON_CODES.WEBDRIVER_ACTIVE, weights: WEIGHTS.webdriver, actorName: 'Automated-Headless-Browser', actorFamily: 'HeadlessBrowser' });
    }
    if (cs.webglRenderer && /swiftshader|llvmpipe|softpipe/i.test(cs.webglRenderer)) {
      items.push({ id: 'software_rasterizer_detected', reasonCode: REASON_CODES.SOFTWARE_RASTERIZER, weights: WEIGHTS.softwareRasterizer, actorName: 'Headless-Emulator', actorFamily: 'HeadlessBrowser' });
    }
    if (cs.hasChromeObject === false && /Chrome\//.test(ua) && !/Edg\/|OPR\//.test(ua)) {
      items.push({ id: 'chrome_ua_without_chrome_object', reasonCode: REASON_CODES.BROWSER_ENVIRONMENT_INCONSISTENT, weights: WEIGHTS.missingChromeObject, actorFamily: 'HeadlessBrowser' });
    }
    if (cs.screenConsistency === false) {
      items.push({ id: 'inconsistent_screen_metrics', reasonCode: REASON_CODES.BROWSER_ENVIRONMENT_INCONSISTENT, weights: WEIGHTS.inconsistentScreen });
    }
    if (cs.navigatorConsistency === false) {
      items.push({ id: 'navigator_object_modified', reasonCode: REASON_CODES.BROWSER_ENVIRONMENT_INCONSISTENT, weights: WEIGHTS.navigatorTampered, actorName: 'Automated-Headless-Browser', actorFamily: 'HeadlessBrowser' });
    }
    if (cs.languagesPresent === false) {
      items.push({ id: 'navigator_languages_empty', reasonCode: REASON_CODES.BROWSER_ENVIRONMENT_INCONSISTENT, weights: WEIGHTS.noBrowserLanguages, actorFamily: 'HeadlessBrowser' });
    }
    const claimed = engineFromUserAgent(ua);
    if (cs.engine && claimed && cs.engine !== claimed) {
      items.push({ id: 'ua_engine_mismatch', reasonCode: REASON_CODES.BROWSER_ENVIRONMENT_INCONSISTENT, weights: WEIGHTS.uaEngineMismatch, detail: `${claimed}!=${cs.engine}`, actorFamily: 'HeadlessBrowser' });
    }
    if (cs.windowConsistency === false) {
      items.push({ id: 'inconsistent_window_metrics', reasonCode: REASON_CODES.BROWSER_ENVIRONMENT_INCONSISTENT, weights: WEIGHTS.inconsistentWindow });
    }
    // Android Chrome has no plugins and sends a Linux desktop UA in desktop mode: skip it when the hints say Android
    if (cs.hasPlugins === false && /Chrome\//.test(ua) && !/Edg\/|OPR\/|Mobile|Android/.test(ua) && environment.hintOs !== 'android') {
      items.push({ id: 'desktop_chrome_without_plugins', reasonCode: REASON_CODES.BROWSER_ENVIRONMENT_INCONSISTENT, weights: WEIGHTS.desktopChromeNoPlugins, actorFamily: 'HeadlessBrowser' });
    }
    if (hasScriptedPointer(cs)) {
      items.push({ id: 'pointer_path_scripted', reasonCode: REASON_CODES.BROWSER_ENVIRONMENT_INCONSISTENT, weights: WEIGHTS.scriptedPointerPath, detail: `speed_cv=${cs.pointerSpeedCv}` });
    }
    if (cs.clickWithoutPointer === true) {
      items.push({ id: 'click_without_pointer_path', reasonCode: REASON_CODES.BROWSER_ENVIRONMENT_INCONSISTENT, weights: WEIGHTS.clickWithoutPointerPath });
    }
    if (hasHumanInteraction(cs)) {
      items.push({ id: 'human_interaction_biometrics_detected', reasonCode: REASON_CODES.BIOMETRIC_ENTROPY_OBSERVED, weights: WEIGHTS.humanInteraction, actorName: 'Interactive Browser Session' });
    } else if ((cs.interactionCount || 0) > 5 && !hasScriptedPointer(cs)) {
      items.push({ id: 'keyboard_or_touch_interaction', weights: WEIGHTS.keyboardInteraction });
    }
  }

  // --- Referral (recorded, not weighted: AI agents can arrive from AI answers too) ---
  const ref = meta.enrichment?.referral;
  if (ref?.type === 'ai_answer') {
    items.push({ id: 'referred_by_ai_answer', reasonCode: REASON_CODES.AI_REFERRAL, weights: {}, detail: ref.source });
  }

  // --- Signed agent requests (Web Bot Auth), checked on the server ---
  const sig = meta.enrichment?.signature;
  if (sig) {
    const detail = sig.agent ? `${sig.status}:${sig.agent}` : sig.status;
    if (sig.status === 'invalid' || sig.status === 'unknown_key' || sig.status === 'expired' || sig.status === 'replayed') {
      // Claims a known agent's signature that does not check out: a forgery or a replay.
      items.push({ id: 'signed_agent_failed', reasonCode: REASON_CODES.SIGNED_AGENT_FAILED, weights: WEIGHTS.signedAgentFailed, detail, actorName: 'Forged-Agent-Signature' });
    } else if (sig.status === 'unlisted_agent') {
      // Announces itself as a signing agent we do not know: almost certainly automated.
      items.push({ id: 'signed_agent_unlisted', reasonCode: REASON_CODES.SIGNED_AGENT_UNLISTED, weights: WEIGHTS.signedAgentUnlisted, detail, actorName: 'Unlisted-Signed-Agent', actorFamily: 'AutonomousAgent' });
    } else if (sig.status === 'malformed' || sig.status === 'unsupported') {
      items.push({ id: 'signature_headers_unusable', weights: WEIGHTS.signatureHeadersUnusable, detail });
    }
  }

  return items;
}

/**
 * The engine a browser User-Agent implies, or undefined when it names none clearly. Every iOS
 * browser runs WebKit, whatever brand it names (CriOS, FxiOS, EdgiOS).
 */
export function engineFromUserAgent(ua: string): 'gecko' | 'blink' | 'webkit' | undefined {
  if (!/^Mozilla\/5\.0 /.test(ua)) return undefined;
  if (/iPhone|iPad|iPod/.test(ua)) return 'webkit';
  if (/Firefox\/\d/.test(ua) && /Gecko\/\d/.test(ua) && !/Chrome\/|Seamonkey/i.test(ua)) return 'gecko';
  if (/(Chrome|Chromium|Edg|OPR)\/\d/.test(ua)) return 'blink';
  if (/Version\/[\d.]+ (Mobile\/\w+ )?Safari\/\d/.test(ua) && /Macintosh/.test(ua)) return 'webkit';
  return undefined;
}
