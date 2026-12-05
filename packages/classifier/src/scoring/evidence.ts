import { ActorFamily, ClientTelemetrySignals, ReasonCode, REASON_CODES, RequestMetadata, ScoredClass } from '../types';
import { KnownFacts } from '../facts/known-facts';
import { readHeader } from '../headers';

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
 * crawlers are only recognized through network evidence.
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
 * Layer 4 decision model trained on labeled traffic. Values are heuristic.
 */
export const WEIGHTS = {
  browserUa: { human_browser: 1.0, ai_agent: 0.5, automation_tool: 0.3 },
  nonBrowserUa: { human_browser: -3.0, automation_tool: 0.4, ai_agent: 0.4 },
  agentKeywordUa: { ai_agent: 2.5, human_browser: -2.0 },

  browserHeadersPresent: { human_browser: 0.5 },
  missingBrowserHeaders: { automation_tool: 2.5, ai_agent: 1.0, human_browser: -2.0 },
  clientHintsOnNonChromium: { automation_tool: 1.5, ai_agent: 0.5, human_browser: -1.0 },
  platformMismatch: { automation_tool: 1.5, ai_agent: 1.0, human_browser: -1.5 },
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
  keyboardInteraction: { human_browser: 1.0 },
} satisfies Record<string, Partial<Record<ScoredClass, number>>>;

/** Families whose published ranges belong to AI products rather than search engines. */
const AI_VENDOR_FAMILIES = new Set<ActorFamily>(['OpenAI', 'Anthropic', 'Perplexity', 'ByteDance', 'Cohere', 'CommonCrawl', 'Mistral', 'Meta']);
const SEARCH_VENDOR_FAMILIES = new Set<ActorFamily>(['Google', 'Microsoft', 'Apple']);

const AGENT_UA_KEYWORDS = /\b(agent|assistant|operator|computer-use|computeruse)\b/i;

export function isBrowserUa(ua: string): boolean {
  return ua.includes('Mozilla/') && /(Chrome\/|Safari\/|Firefox\/|Edg\/|Gecko\/)/.test(ua);
}

function isChromiumUa(ua: string): boolean {
  return /(Chrome\/|Chromium\/|Edg\/|OPR\/)/.test(ua);
}

function uaPlatform(ua: string): string | undefined {
  if (/Windows NT/.test(ua)) return 'windows';
  if (/Android/.test(ua)) return 'android';
  if (/iPhone|iPad|iPod/.test(ua)) return 'ios';
  if (/Macintosh|Mac OS X/.test(ua)) return 'macos';
  if (/CrOS/.test(ua)) return 'chromeos';
  if (/Linux/.test(ua)) return 'linux';
  return undefined;
}

function hintPlatform(value: string): string | undefined {
  const v = value.replace(/"/g, '').trim().toLowerCase();
  if (!v) return undefined;
  if (v === 'windows') return 'windows';
  if (v === 'macos') return 'macos';
  if (v === 'android') return 'android';
  if (v === 'ios') return 'ios';
  if (v === 'chrome os' || v === 'chromeos') return 'chromeos';
  if (v === 'linux') return 'linux';
  return undefined;
}

/** True when the client signals show real interaction (pointer movement with variety). */
export function hasHumanInteraction(cs: ClientTelemetrySignals | undefined): boolean {
  return !!cs && (cs.interactionCount || 0) > 2 && (cs.mouseEntropy || 0) > 1.0;
}

/**
 * Collects evidence from one request. Pure: no I/O. Network and reverse-DNS facts
 * arrive pre-computed in meta.enrichment.
 */
export function collectEvidence(meta: RequestMetadata, ua: string, facts: KnownFacts): EvidenceItem[] {
  const items: EvidenceItem[] = [];
  const browser = isBrowserUa(ua);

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

    const hinted = hintPlatform(h('sec-ch-ua-platform'));
    const claimed = uaPlatform(ua);
    if (browser && hinted && claimed && hinted !== claimed && !(hinted === 'linux' && claimed === 'android')) {
      items.push({ id: 'platform_hint_mismatch', reasonCode: REASON_CODES.HEADER_INCONSISTENT, weights: WEIGHTS.platformMismatch, detail: `${claimed}!=${hinted}`, actorName: 'Spoofed-Browser-Scraper' });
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
    if (hasHumanInteraction(cs)) {
      items.push({ id: 'human_interaction_biometrics_detected', reasonCode: REASON_CODES.BIOMETRIC_ENTROPY_OBSERVED, weights: WEIGHTS.humanInteraction, actorName: 'Interactive Browser Session' });
    } else if ((cs.interactionCount || 0) > 5) {
      items.push({ id: 'keyboard_or_touch_interaction', weights: WEIGHTS.keyboardInteraction });
    }
  }

  // --- Referral (recorded, not weighted: AI agents can arrive from AI answers too) ---
  const ref = meta.enrichment?.referral;
  if (ref?.type === 'ai_answer') {
    items.push({ id: 'referred_by_ai_answer', reasonCode: REASON_CODES.AI_REFERRAL, weights: {}, detail: ref.source });
  }

  return items;
}
