import type { SignatureEvidence } from './web-bot-auth';
import type { ClientEnvironment } from './client-environment';
import type { VendorMode } from './facts/vendors';
import type { EdgeEvidence } from './edge';

/**
 * Epistemic Traffic Classifier Taxonomy
 * Distinguishes Actor Type, Actor Identity, Activity Type, and Verification Status.
 */

/**
 * High-level behavioural actor types.
 */
export type ActorType =
  | 'human_browser'     // Interactive browser driven by human signals
  | 'ai_crawler'       // Foundation model pre-training or bulk dataset crawler
  | 'ai_agent'         // Real-time inference, RAG retrieval, or tool-calling automation
  | 'search_crawler'   // Traditional search engine indexer (SEO)
  | 'automation_tool'  // Developer tool, HTTP client library, headless automation
  | 'unknown';         // Ambiguous, conflicting, or unrecognised metadata

/**
 * Legacy category mappings for backward compatibility.
 */
export type TrafficCategory =
  | 'human'
  | 'llm_training'
  | 'ai_agent'
  | 'search_engine'
  | 'generic_bot';

/**
 * High-level AI or bot actor families.
 */
export type ActorFamily =
  | 'OpenAI'
  | 'Anthropic'
  | 'Perplexity'
  | 'Google'
  | 'Microsoft'
  | 'ByteDance'
  | 'Meta'
  | 'Cohere'
  | 'Amazon'
  | 'CommonCrawl'
  | 'Apple'
  | 'Mistral'
  | 'xAI'
  | 'DeepSeek'
  | 'Alibaba'
  | 'Moonshot'
  | 'Baidu'
  | 'Zhipu'
  | 'AutonomousAgent'
  | 'HeadlessBrowser'
  | 'DeveloperTool'
  | 'GenericCrawler'
  | 'VerifiedHuman'
  | 'Unknown';

/**
 * Inferred intent of the agent or visitor.
 * Note: Intent is inferred from known role profiles, not direct proof of downstream use.
 */
export type TrafficIntent =
  | 'pre_training'
  | 'rag_inference'
  | 'seo_index'
  | 'data_harvest'
  | 'user_browse'
  | 'automated_probe'
  | 'unknown';

/**
 * Verification status of the client identity claim.
 */
export type VerificationStatus =
  | 'verified'     // Cryptographically or network-range (CIDR) verified identity
  | 'claimed'      // Declared identity via User-Agent token without network verification
  | 'inferred'     // Derived via heuristics (e.g. browser headers, biometrics)
  | 'unverified'   // Signature matched or heuristic found, but origin unconfirmed
  | 'unknown';     // Insufficient evidence to establish status

/**
 * Observed activity type from request context.
 */
export type ActivityType =
  | 'page_view'
  | 'content_fetch'
  | 'api_query'
  | 'unknown';

/**
 * Standard classification reason codes.
 */
export const REASON_CODES = {
  SIGNATURE_MATCHED: 'SIGNATURE_MATCHED',
  CIDR_VERIFIED: 'CIDR_VERIFIED',
  CIDR_UNVERIFIED: 'CIDR_UNVERIFIED',
  HEADER_ANOMALY: 'HEADER_ANOMALY',
  STANDARD_BROWSER_HEADERS: 'STANDARD_BROWSER_HEADERS',
  WEBDRIVER_ACTIVE: 'WEBDRIVER_ACTIVE',
  SOFTWARE_RASTERIZER: 'SOFTWARE_RASTERIZER',
  BIOMETRIC_ENTROPY_OBSERVED: 'BIOMETRIC_ENTROPY_OBSERVED',
  EMPTY_USER_AGENT: 'EMPTY_USER_AGENT',
  CONFLICTING_SIGNALS: 'CONFLICTING_SIGNALS',
  UNKNOWN_CLIENT: 'UNKNOWN_CLIENT',
  // Evidence-scoring codes (Phase 1)
  RDNS_VERIFIED: 'RDNS_VERIFIED',
  RDNS_FAILED: 'RDNS_FAILED',
  APPROVED_IDENTIFIER: 'APPROVED_IDENTIFIER',
  DATACENTER_IP: 'DATACENTER_IP',
  VPN_PROXY_IP: 'VPN_PROXY_IP',
  RESIDENTIAL_IP: 'RESIDENTIAL_IP',
  AI_VENDOR_IP: 'AI_VENDOR_IP',
  SEARCH_VENDOR_IP: 'SEARCH_VENDOR_IP',
  HEADER_INCONSISTENT: 'HEADER_INCONSISTENT',
  BROWSER_ENVIRONMENT_INCONSISTENT: 'BROWSER_ENVIRONMENT_INCONSISTENT',
  AI_REFERRAL: 'AI_REFERRAL',
  LOW_EVIDENCE: 'LOW_EVIDENCE',
  /** A decision model (Layer 4) gave the label. */
  DECISION_MODEL: 'DECISION_MODEL',
  // Client environment codes (Phase 2)
  HEADLESS_CLIENT_HINT: 'HEADLESS_CLIENT_HINT',
  IN_APP_BROWSER: 'IN_APP_BROWSER',
  // Signed agent requests (Phase 2)
  SIGNED_AGENT_VERIFIED: 'SIGNED_AGENT_VERIFIED',
  SIGNED_AGENT_FAILED: 'SIGNED_AGENT_FAILED',
  SIGNED_AGENT_UNLISTED: 'SIGNED_AGENT_UNLISTED',
} as const;

export type ReasonCode = typeof REASON_CODES[keyof typeof REASON_CODES];

/**
 * Client telemetry collected via the micro-sensor SDK.
 */
export interface ClientTelemetrySignals {
  webdriver?: boolean;
  hasChromeObject?: boolean;
  hasPlugins?: boolean;
  screenConsistency?: boolean;
  /** Environment checks, sent as booleans (Phase 2 item 8). True means consistent with an ordinary browser. */
  navigatorConsistency?: boolean;
  languagesPresent?: boolean;
  windowConsistency?: boolean;
  /**
   * Rendering engine the page found by feature tests, not from the User-Agent: `gecko` (Firefox),
   * `blink` (Chrome, Edge, Opera) or `webkit` (Safari, every iOS browser). Missing when unsure.
   */
  engine?: 'gecko' | 'blink' | 'webkit';
  /** Milliseconds a short fixed loop took to run. Recorded only, carries no weight. */
  jsTimingMs?: number;
  webglRenderer?: string;
  mouseEntropy?: number;
  scrollEntropy?: number;
  /** Behaviour checks, sent only when behaviour is enabled (DEC-005). */
  pointerStraightness?: number;
  pointerSpeedCv?: number;
  clickWithoutPointer?: boolean;
  dwellTimeMs?: number;
  interactionCount?: number;
  viewportWidth?: number;
  viewportHeight?: number;
}

/**
 * Incoming request metadata extracted by Edge/Server middleware or Ingestion API.
 */
export interface RequestMetadata {
  userAgent: string;
  ip?: string;
  method?: string;
  path?: string;
  headers?: Record<string, string | string[] | undefined>;
  clientSignals?: ClientTelemetrySignals;
  /**
   * Results of server-side lookups done before classification (ASN, reverse DNS,
   * referral). The middleware leaves this empty. The ingestion server fills it in.
   */
  enrichment?: RequestEnrichment;
}

/** Network facts about the client IP (see @trafficpulse/classifier/server describeNetwork). */
export interface NetworkEvidence {
  networkType: 'datacenter' | 'vpn_proxy' | 'residential_or_mobile' | 'unknown';
  asn?: number;
  org?: string;
  basis?: string;
}

/** Forward-confirmed reverse DNS result (see @trafficpulse/classifier/server RdnsVerifier). */
export interface RdnsEvidence {
  status: 'verified' | 'failed' | 'not_applicable' | 'error';
  hostname?: string;
  reason?: string;
}

export interface ReferralEvidence {
  type: 'ai_answer' | 'search' | 'social' | 'other' | 'direct';
  source?: string;
}

export interface RequestEnrichment {
  network?: NetworkEvidence;
  rdns?: RdnsEvidence;
  referral?: ReferralEvidence;
  /** Web Bot Auth result (see @trafficpulse/classifier/server WebBotAuthVerifier). */
  signature?: SignatureEvidence;
  /** TLS and HTTP/2 fingerprints from a CDN connector (Tier 3). Stored and matched, not scored. */
  edge?: EdgeEvidence;
}

/** Classes the evidence scorer assigns scores to. */
export type ScoredClass = Exclude<ActorType, 'unknown'>;

/** Which layer produced the label. */
export type DecisionLayer = 'fast_path' | 'evidence_scoring' | 'decision_model';

/** What the decision model (Layer 4) answered for a request, whether or not it changed the label. */
export interface ModelDecision {
  /** Model name from its file or server. */
  model: string;
  /** Probability per class, as the model gave it (after calibration when the file has one). */
  probabilities: Record<string, number>;
  /** The class with the highest probability. */
  top: string;
  /** True when the label was changed to the model's answer. */
  applied: boolean;
  /** Why it was not applied, when it was not. */
  reason?: 'shadow' | 'not_open' | 'below_threshold' | 'unknown_class' | 'kept_label';
  /** True when the probabilities come from a calibration fitted on held-out data. */
  calibrated: boolean;
  latencyMs?: number;
}

/**
 * Structured epistemic classification result.
 */
export interface ClassificationResult {
  // Epistemic classification
  actorType: ActorType;
  actorName?: string;
  activityType: ActivityType;
  verificationStatus: VerificationStatus;
  confidence: number; // Heuristic score between 0.0 and 1.0 (not calibrated probability)
  /** 'calibrated' only when a decision model with a held-out calibration set the label (DEC-040). */
  confidenceType: 'heuristic' | 'calibrated';
  evidence: string[];
  reasonCodes: string[];
  classifierVersion: string;
  classifiedAt: string;

  // Backward compatibility fields
  category: TrafficCategory;
  botIdentifier?: string;
  actorFamily: ActorFamily;
  intent: TrafficIntent;
  verifiedOrigin: boolean;
  signals: string[];

  // Evidence-scoring details (absent on fallback results built by the middleware)
  /** Layer that decided the label. */
  decidedBy?: DecisionLayer;
  /** Layer 4 answer, when a decision model ran (DEC-039). */
  modelDecision?: ModelDecision;
  /** Heuristic per-class scores from evidence scoring (sum to 1). Not calibrated probabilities. */
  scores?: Partial<Record<ScoredClass, number>>;
  /** Vendor id from the vendor registry, when a declared agent was matched (e.g. "openai"). */
  vendorId?: string;
  /** How that vendor reaches the site with this agent (e.g. "search_index" for OAI-SearchBot). */
  agentMode?: VendorMode;
  /**
   * OS, browser and in-app status, described separately from the actor label (a person
   * and an agent can use the same environment). Absent on middleware fallback results.
   */
  clientEnvironment?: ClientEnvironment;
}
