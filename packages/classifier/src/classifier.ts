import { BotRule } from './signatures';
import { KnownFacts, getDefaultKnownFacts } from './facts/known-facts';
import { ApprovedIdentifierFact } from './facts/types';
import { collectEvidence, EvidenceItem, hasHumanInteraction, hasScriptedPointer } from './scoring/evidence';
import { combineEvidence, strongestFor, LABEL_THRESHOLD, LABEL_MARGIN } from './scoring/combine';
import { ClientEnvironment, describeClientEnvironment } from './client-environment';
import { vendorAgentForIdentifier } from './facts/vendors';
import {
  ClassificationResult,
  RequestMetadata,
  ActorType,
  VerificationStatus,
  ActivityType,
  TrafficCategory,
  ActorFamily,
  TrafficIntent,
  REASON_CODES,
  ScoredClass,
  DecisionLayer,
} from './types';

export const CLASSIFIER_VERSION = '3.6.0-evidence';

/** Confidence ceilings per kind of evidence. Values are heuristic, not calibrated. */
export const CONFIDENCE = {
  verified: 0.95,
  approvedIdentifier: 0.9,
  approvedNetwork: 0.8,
  claimed: 0.75,
  unverified: 0.55,
  scoredInferred: 0.9,
  scoredClaimed: 0.75,
  unknownMax: 0.4,
  empty: 0.3,
} as const;

interface Identity {
  actorType: ActorType;
  actorName: string;
  category: TrafficCategory;
  actorFamily: ActorFamily;
  intent: TrafficIntent;
  source: 'signature' | 'approved_identifier';
}

/**
 * Layered, evidence-based traffic classifier.
 *
 * Layer 1, fast path (hard evidence and declared identities):
 *   - identifiers a person approved (IP range, network, User-Agent token)
 *   - known bot signatures, checked against vendor IP ranges and reverse DNS
 * Layer 2, evidence scoring (everything else):
 *   - User-Agent shape, header consistency, network type, vendor networks and
 *     browser-sensor results each add weight to the candidate classes; the result is
 *     only labeled when one class clearly leads, otherwise it is "unknown".
 *
 * classify() is synchronous and does no I/O, so it can run in Edge middleware. Lookups
 * that need the network (ASN, reverse DNS) run on the server beforehand and are passed
 * in through meta.enrichment.
 */
export class TrafficClassifier {
  public static classify(meta: RequestMetadata, facts: KnownFacts = getDefaultKnownFacts()): ClassificationResult {
    const ua = (meta.userAgent || '').trim();
    const nowIso = new Date().toISOString();
    const env = describeClientEnvironment(ua, meta.headers, facts);
    return withEnvironment(TrafficClassifier.decide(meta, ua, facts, env, nowIso), env);
  }

  private static decide(meta: RequestMetadata, ua: string, facts: KnownFacts, env: ClientEnvironment, nowIso: string): ClassificationResult {
    if (!ua) {
      return build({
        identity: { actorType: 'unknown', actorName: 'Empty-User-Agent', category: 'generic_bot', actorFamily: 'GenericCrawler', intent: 'unknown', source: 'signature' },
        activityType: 'unknown',
        verificationStatus: 'unknown',
        confidence: CONFIDENCE.empty,
        evidence: ['empty_or_whitespace_user_agent'],
        reasonCodes: [REASON_CODES.EMPTY_USER_AGENT],
        decidedBy: 'fast_path',
        nowIso,
      });
    }

    // ---------------------------------------------------------------
    // Layer 1a: network identifiers approved by a person (hard evidence)
    // ---------------------------------------------------------------
    const approved = facts.matchIdentifiers(ua, meta.ip, meta.enrichment?.network?.asn, [meta.enrichment?.edge?.ja4, meta.enrichment?.edge?.ja3]);
    const networkFact = approved.find((f) => f.kind === 'ip_cidr') || approved.find((f) => f.kind === 'asn');
    if (networkFact) {
      const identity = identityFromFact(networkFact);
      const isCidr = networkFact.kind === 'ip_cidr';
      return build({
        identity,
        activityType: activityForActor(identity.actorType, identity.intent),
        verificationStatus: isCidr ? 'verified' : 'inferred',
        verifiedOrigin: isCidr,
        confidence: isCidr ? CONFIDENCE.approvedIdentifier : CONFIDENCE.approvedNetwork,
        evidence: [`approved_identifier:${networkFact.kind}:${networkFact.value}`],
        reasonCodes: [REASON_CODES.APPROVED_IDENTIFIER],
        decidedBy: 'fast_path',
        nowIso,
      });
    }

    // ---------------------------------------------------------------
    // Layer 1b: signed agent request (Web Bot Auth), verified on the server
    // ---------------------------------------------------------------
    const signed = TrafficClassifier.classifySigned(meta, facts, nowIso);
    if (signed) return signed;

    // ---------------------------------------------------------------
    // Layer 1c: declared identity (bot signature or approved UA token)
    // ---------------------------------------------------------------
    const rule = facts.botRules.find((r) => r.pattern.test(ua));
    const uaFact = approved.find((f) => f.kind === 'user_agent_token');
    if (rule || uaFact) {
      return TrafficClassifier.classifyDeclared(meta, facts, rule ? identityFromRule(rule) : identityFromFact(uaFact!), nowIso);
    }

    // ---------------------------------------------------------------
    // Layer 1d: TLS fingerprint approved by a person. Last on the fast path, so it only
    // decides what a signature, a published range, reverse DNS and a declared identity
    // leave open. Many clients share one JA4 (every program on the same HTTP library),
    // so it must never override hard evidence.
    // ---------------------------------------------------------------
    const fpFact = approved.find((f) => f.kind === 'tls_fingerprint');
    if (fpFact) {
      const identity = identityFromFact(fpFact);
      return build({
        identity,
        activityType: activityForActor(identity.actorType, identity.intent),
        verificationStatus: 'inferred',
        verifiedOrigin: false,
        confidence: CONFIDENCE.approvedNetwork,
        evidence: [`approved_identifier:${fpFact.kind}:${fpFact.value}`],
        reasonCodes: [REASON_CODES.APPROVED_IDENTIFIER],
        decidedBy: 'fast_path',
        nowIso,
      });
    }

    // ---------------------------------------------------------------
    // Layer 2: evidence scoring
    // ---------------------------------------------------------------
    return TrafficClassifier.classifyByEvidence(meta, ua, facts, env, nowIso);
  }

  /**
   * A request whose Web Bot Auth signature the server verified against the key directory
   * of a known agent. The signature proves who sent it, independent of IP and User-Agent.
   */
  private static classifySigned(meta: RequestMetadata, facts: KnownFacts, nowIso: string): ClassificationResult | undefined {
    const sig = meta.enrichment?.signature;
    if (sig?.status !== 'verified') return undefined;
    const agent = facts.signatureAgent(sig.agent);
    if (!agent) return undefined;
    const result = build({
      identity: {
        actorType: agent.actorType,
        actorName: agent.actorName,
        category: actorTypeToCategory(agent.actorType),
        actorFamily: agent.actorFamily,
        intent: agent.intent || defaultIntent(agent.actorType, agent.actorFamily),
        source: 'approved_identifier',
      },
      activityType: activityForActor(agent.actorType, agent.intent || defaultIntent(agent.actorType, agent.actorFamily)),
      verificationStatus: 'verified',
      verifiedOrigin: true,
      confidence: CONFIDENCE.verified,
      evidence: [`web_bot_auth_verified:${agent.origin}`, `keyid:${sig.keyid || ''}`],
      reasonCodes: [REASON_CODES.SIGNED_AGENT_VERIFIED],
      decidedBy: 'fast_path',
      nowIso,
    });
    if (agent.vendorId) result.vendorId = agent.vendorId;
    if (agent.mode) result.agentMode = agent.mode;
    return result;
  }

  /** A client that says who it is. The claim is checked, never trusted on its own. */
  private static classifyDeclared(meta: RequestMetadata, facts: KnownFacts, identity: Identity, nowIso: string): ClassificationResult {
    const evidence: string[] = [];
    const reasonCodes: string[] = [];
    if (identity.source === 'signature') {
      evidence.push(`matched_rule:${identity.actorName}`);
      reasonCodes.push(REASON_CODES.SIGNATURE_MATCHED);
    } else {
      evidence.push(`approved_identifier:user_agent_token:${identity.actorName}`);
      reasonCodes.push(REASON_CODES.APPROVED_IDENTIFIER);
    }

    let verificationStatus: VerificationStatus = 'claimed';
    let confidence: number = CONFIDENCE.claimed;
    let verifiedOrigin = false;

    const range = facts.matchVendorRange(meta.ip, identity.actorFamily);
    const rdns = meta.enrichment?.rdns;
    if (meta.ip && range.matches) {
      verificationStatus = 'verified';
      confidence = CONFIDENCE.verified;
      verifiedOrigin = true;
      evidence.push(`verified_cidr:${range.matchedCidr}`);
      if (range.matchedList) evidence.push(`verified_list:${range.matchedList}`);
      reasonCodes.push(REASON_CODES.CIDR_VERIFIED);
    } else if (rdns?.status === 'verified') {
      verificationStatus = 'verified';
      confidence = CONFIDENCE.verified;
      verifiedOrigin = true;
      evidence.push(`rdns_forward_confirmed:${rdns.hostname || ''}`);
      reasonCodes.push(REASON_CODES.RDNS_VERIFIED);
    } else if (meta.ip && (range.published || rdns?.status === 'failed')) {
      verificationStatus = 'unverified';
      confidence = CONFIDENCE.unverified;
      if (range.published) {
        evidence.push('ip_not_in_published_actor_ranges');
        reasonCodes.push(REASON_CODES.CIDR_UNVERIFIED);
      }
      if (rdns?.status === 'failed') {
        evidence.push(`rdns_failed:${rdns.reason || 'unknown'}`);
        reasonCodes.push(REASON_CODES.RDNS_FAILED);
      }
    }

    // A signature that names an agent but fails verification
    const sig = meta.enrichment?.signature;
    if (sig && (sig.status === 'invalid' || sig.status === 'unknown_key' || sig.status === 'expired' || sig.status === 'replayed')) {
      evidence.push(`web_bot_auth_${sig.status}:${sig.agent || ''}`);
      reasonCodes.push(REASON_CODES.SIGNED_AGENT_FAILED);
      if (verificationStatus === 'claimed') {
        verificationStatus = 'unverified';
        confidence = CONFIDENCE.unverified;
      }
    }

    // Corroborating and conflicting client evidence
    const cs = meta.clientSignals;
    if (cs?.webdriver === true) {
      evidence.push('client_webdriver_active');
      reasonCodes.push(REASON_CODES.WEBDRIVER_ACTIVE);
      if (verificationStatus === 'claimed') verificationStatus = 'inferred';
    }

    const isHumanIdentity = identity.actorType === 'human_browser';
    if (!isHumanIdentity && !verifiedOrigin && cs && !hasScriptedPointer(cs) && ((cs.mouseEntropy || 0) > 1.2 || hasHumanInteraction(cs))) {
      // A bot identity with human interaction signals: one of the two is false.
      evidence.push('conflicting_human_biometrics_on_bot_ua');
      reasonCodes.push(REASON_CODES.CONFLICTING_SIGNALS);
      return build({
        identity: { actorType: 'unknown', actorName: 'Conflicting-Evidence', category: 'generic_bot', actorFamily: 'Unknown', intent: 'unknown', source: identity.source },
        activityType: 'unknown',
        verificationStatus: 'unknown',
        confidence: CONFIDENCE.unknownMax,
        evidence,
        reasonCodes,
        decidedBy: 'fast_path',
        nowIso,
      });
    }

    if (meta.enrichment?.network?.networkType === 'datacenter') {
      evidence.push(`ip_datacenter_network:AS${meta.enrichment.network.asn ?? '?'}`);
    }

    return build({
      identity,
      activityType: activityForActor(identity.actorType, identity.intent),
      verificationStatus,
      verifiedOrigin,
      confidence,
      evidence,
      reasonCodes,
      decidedBy: 'fast_path',
      nowIso,
    });
  }

  /** No declared identity: weigh all the evidence. */
  private static classifyByEvidence(meta: RequestMetadata, ua: string, facts: KnownFacts, env: ClientEnvironment, nowIso: string): ClassificationResult {
    const items = collectEvidence(meta, ua, facts, env);
    const outcome = combineEvidence(items);
    const evidence = items.map((i) => (i.detail ? `${i.id}:${i.detail}` : i.id));
    const reasonCodes = dedupe(items.map((i) => i.reasonCode).filter((c): c is NonNullable<typeof c> => !!c));

    if (!outcome.decisive) {
      evidence.push(`top_score:${outcome.top}=${outcome.topScore}`);
      reasonCodes.push(REASON_CODES.LOW_EVIDENCE);
      const nonBrowser = items.some((i) => i.id === 'non_browser_unrecognized_signature');
      return build({
        identity: {
          actorType: 'unknown',
          actorName: nonBrowser ? 'Unrecognized-Client' : 'Ambiguous-Client',
          category: 'generic_bot',
          actorFamily: nonBrowser ? 'GenericCrawler' : 'Unknown',
          intent: nonBrowser ? 'automated_probe' : 'unknown',
          source: 'signature',
        },
        activityType: 'unknown',
        verificationStatus: 'unknown',
        confidence: Math.min(outcome.topScore, CONFIDENCE.unknownMax),
        evidence,
        reasonCodes,
        scores: outcome.scores,
        decidedBy: 'evidence_scoring',
        nowIso,
      });
    }

    const actorType = outcome.top;
    const identity = identityForScored(actorType, items);
    const interactive = items.some((i) => i.id === 'human_interaction_biometrics_detected');
    const verificationStatus: VerificationStatus = actorType === 'human_browser' && !interactive ? 'claimed' : 'inferred';
    const cap = verificationStatus === 'claimed' ? CONFIDENCE.scoredClaimed : CONFIDENCE.scoredInferred;
    if (actorType === 'human_browser' && !interactive) reasonCodes.push(REASON_CODES.STANDARD_BROWSER_HEADERS);

    return build({
      identity,
      activityType: activityForActor(actorType, identity.intent),
      verificationStatus,
      confidence: Math.min(outcome.topScore, cap),
      evidence,
      reasonCodes,
      scores: outcome.scores,
      decidedBy: 'evidence_scoring',
      nowIso,
    });
  }
}

// -------------------------------------------------------------------------
// Helpers
// -------------------------------------------------------------------------

function withEnvironment(result: ClassificationResult, env: ClientEnvironment): ClassificationResult {
  result.clientEnvironment = env;
  // Vendor and mode only for a declared agent whose label the classifier kept
  if (result.vendorId) return result; // set by the signed-request path
  const declared = vendorAgentForIdentifier(result.botIdentifier);
  if (declared && result.actorFamily === declared.vendor.actorFamily && result.actorType !== 'unknown') {
    result.vendorId = declared.vendor.id;
    result.agentMode = declared.agent.mode;
  }
  return result;
}

function dedupe<T>(xs: T[]): T[] {
  return Array.from(new Set(xs));
}

function identityFromRule(rule: BotRule): Identity {
  return {
    actorType: categoryToActorType(rule.category),
    actorName: rule.identifier,
    category: rule.category,
    actorFamily: rule.actorFamily,
    intent: rule.intent,
    source: 'signature',
  };
}

function identityFromFact(f: ApprovedIdentifierFact): Identity {
  return {
    actorType: f.actorType,
    actorName: f.actorName,
    category: actorTypeToCategory(f.actorType),
    actorFamily: f.actorFamily || defaultFamily(f.actorType),
    intent: f.intent || defaultIntent(f.actorType),
    source: 'approved_identifier',
  };
}

function identityForScored(actorType: ScoredClass, items: EvidenceItem[]): Identity {
  const lead = strongestFor(items, actorType);
  const defaults: Record<ScoredClass, { name: string; family: ActorFamily }> = {
    human_browser: { name: 'Standard Browser Request', family: 'VerifiedHuman' },
    ai_agent: { name: 'Undeclared-AI-Agent', family: 'AutonomousAgent' },
    automation_tool: { name: 'Automated-Client', family: 'GenericCrawler' },
    ai_crawler: { name: 'Undeclared-AI-Crawler', family: 'GenericCrawler' },
    search_crawler: { name: 'Undeclared-Search-Fetcher', family: 'GenericCrawler' },
  };
  return {
    actorType,
    actorName: lead?.actorName || defaults[actorType].name,
    category: actorTypeToCategory(actorType),
    actorFamily: lead?.actorFamily || defaults[actorType].family,
    intent: defaultIntent(actorType, lead?.actorFamily),
    source: 'signature',
  };
}

function defaultFamily(actorType: ActorType): ActorFamily {
  switch (actorType) {
    case 'human_browser':
      return 'VerifiedHuman';
    case 'ai_agent':
      return 'AutonomousAgent';
    case 'automation_tool':
      return 'DeveloperTool';
    case 'unknown':
      return 'Unknown';
    default:
      return 'GenericCrawler';
  }
}

function defaultIntent(actorType: ActorType, family?: ActorFamily): TrafficIntent {
  switch (actorType) {
    case 'human_browser':
      return 'user_browse';
    case 'ai_agent':
      return 'rag_inference';
    case 'ai_crawler':
      return 'pre_training';
    case 'search_crawler':
      return 'seo_index';
    case 'automation_tool':
      return family === 'HeadlessBrowser' || family === 'GenericCrawler' ? 'data_harvest' : 'automated_probe';
    default:
      return 'unknown';
  }
}

export function categoryToActorType(category: TrafficCategory): ActorType {
  switch (category) {
    case 'llm_training':
      return 'ai_crawler';
    case 'ai_agent':
      return 'ai_agent';
    case 'search_engine':
      return 'search_crawler';
    case 'generic_bot':
      return 'automation_tool';
    case 'human':
      return 'human_browser';
    default:
      return 'unknown';
  }
}

export function actorTypeToCategory(actorType: ActorType): TrafficCategory {
  switch (actorType) {
    case 'ai_crawler':
      return 'llm_training';
    case 'ai_agent':
      return 'ai_agent';
    case 'search_crawler':
      return 'search_engine';
    case 'human_browser':
      return 'human';
    default:
      return 'generic_bot';
  }
}

function activityForActor(actorType: ActorType, intent: TrafficIntent): ActivityType {
  if (actorType === 'unknown') return 'unknown';
  switch (intent) {
    case 'rag_inference':
      return 'api_query';
    case 'pre_training':
    case 'seo_index':
    case 'data_harvest':
    case 'automated_probe':
      return 'content_fetch';
    case 'user_browse':
      return 'page_view';
    default:
      return 'unknown';
  }
}

function build(args: {
  identity: Identity;
  activityType: ActivityType;
  verificationStatus: VerificationStatus;
  verifiedOrigin?: boolean;
  confidence: number;
  evidence: string[];
  reasonCodes: string[];
  scores?: Record<ScoredClass, number>;
  decidedBy: DecisionLayer;
  nowIso: string;
}): ClassificationResult {
  const { identity } = args;
  const isBotLike = identity.actorType !== 'human_browser';
  return {
    actorType: identity.actorType,
    actorName: identity.actorName,
    activityType: args.activityType,
    verificationStatus: args.verificationStatus,
    confidence: Math.round(args.confidence * 1000) / 1000,
    confidenceType: 'heuristic',
    evidence: args.evidence,
    reasonCodes: dedupe(args.reasonCodes),
    classifierVersion: CLASSIFIER_VERSION,
    classifiedAt: args.nowIso,
    category: identity.category,
    botIdentifier: isBotLike ? identity.actorName : undefined,
    actorFamily: identity.actorFamily,
    intent: identity.intent,
    verifiedOrigin: args.verifiedOrigin ?? false,
    signals: args.evidence,
    decidedBy: args.decidedBy,
    scores: args.scores,
  };
}

// -------------------------------------------------------------------------
// Layer 4: decision model (DEC-039)
// -------------------------------------------------------------------------

/** When the decision model may change a label. */
export type DecisionApplyMode =
  /** Record the model's answer next to the label; never change the label (default). */
  | 'shadow'
  /** Change only labels that evidence scoring left unknown. */
  | 'unknown_only'
  /** Change any label not settled by the fast path or hard evidence. */
  | 'open';

const MODEL_CLASSES = new Set<string>(['human_browser', 'ai_agent', 'automation_tool', 'ai_crawler', 'search_crawler']);

/**
 * Applies a decision model's probabilities to a classification. The fast path and hard
 * evidence (verified identities, vendor IP ranges) are never overridden. A label is given only
 * when the model's top class reaches the same threshold and margin as evidence scoring
 * (LABEL_THRESHOLD, LABEL_MARGIN); those numbers are not changed here. The result is
 * `inferred`, decided by `decision_model`, and its confidence is the model's probability,
 * capped like an evidence-scored label unless the model is calibrated.
 */
export function applyModelDecision(
  result: ClassificationResult,
  meta: RequestMetadata,
  facts: KnownFacts,
  answer: { model: string; probabilities: Record<string, number>; calibrated?: boolean; latencyMs?: number },
  mode: DecisionApplyMode,
  hardEvidence: boolean,
  opts: { calibratedConfidence?: boolean } = {}
): ClassificationResult {
  const ranked = Object.entries(answer.probabilities)
    .filter(([, p]) => Number.isFinite(p))
    .sort((a, b) => b[1] - a[1]);
  const [top, topP] = ranked[0] ?? ['unknown', 0];
  const second = ranked[1]?.[1] ?? 0;
  const decision: NonNullable<ClassificationResult['modelDecision']> = {
    model: answer.model,
    probabilities: answer.probabilities,
    top,
    applied: false,
    calibrated: !!answer.calibrated,
    latencyMs: answer.latencyMs,
  };
  const open = result.decidedBy === 'evidence_scoring' && !hardEvidence;
  // Calibrated probabilities replace the heuristic confidence only when asked (DEC-040).
  const useCalibrated = !!answer.calibrated && !!opts.calibratedConfidence;
  const out: ClassificationResult = { ...result, modelDecision: decision };
  if (mode === 'shadow') return (decision.reason = 'shadow'), out;
  if (!open) return (decision.reason = 'not_open'), out;
  const keep = (reason: NonNullable<typeof decision.reason>): ClassificationResult => {
    decision.reason = reason;
    const p = answer.probabilities[out.actorType];
    if (useCalibrated && Number.isFinite(p)) {
      out.confidence = Math.round(p * 1000) / 1000;
      out.confidenceType = 'calibrated';
    }
    return out;
  };
  if (mode === 'unknown_only' && result.actorType !== 'unknown') return keep('kept_label');
  if (!MODEL_CLASSES.has(top)) return keep('unknown_class');
  if (!(topP >= LABEL_THRESHOLD && topP - second >= LABEL_MARGIN)) return keep('below_threshold');

  const ua = meta.userAgent || '';
  const env = result.clientEnvironment ?? describeClientEnvironment(ua, meta.headers, facts);
  const items = collectEvidence(meta, ua, facts, env);
  const actorType = top as ScoredClass;
  const identity = identityForScored(actorType, items);
  const confidence = useCalibrated ? topP : Math.min(topP, CONFIDENCE.scoredInferred);
  const built = build({
    identity,
    activityType: activityForActor(actorType, identity.intent),
    verificationStatus: 'inferred',
    confidence,
    evidence: [...result.evidence, `decision_model:${answer.model}:${top}=${Math.round(topP * 1000) / 1000}`],
    reasonCodes: [...result.reasonCodes.filter((c) => c !== REASON_CODES.LOW_EVIDENCE), REASON_CODES.DECISION_MODEL],
    scores: result.scores as Record<ScoredClass, number> | undefined,
    decidedBy: 'decision_model',
    nowIso: result.classifiedAt,
  });
  if (useCalibrated) built.confidenceType = 'calibrated';
  decision.applied = true;
  delete decision.reason;
  built.modelDecision = decision;
  return withEnvironment(built, env);
}
