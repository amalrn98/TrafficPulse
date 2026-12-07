import { TrafficClassifier, readHeader, parseEdgeFromRecord, buildDecisionInput, applyModelDecision, ClassificationResult } from '@trafficpulse/classifier';
import { getDecisionConfig, inDecisionScope } from './decision';
import { knownFactsStore } from './known-facts-store';
import { enrichRequest } from './enrichment';
import { dbStore } from './db';
import { maskIpAddress } from './ip-utils';
import { attachToSession, SessionAttachResult } from './sessions';
import { recordForReview } from './review';
import { logger } from './logger';
import { metricsRegistry } from './metrics';
import { getClickHouseSink, rowFromEvent } from './clickhouse';
import { integrationTierFor } from './tiers';
import { publishEventStored } from './live';
import type { ValidatedIngestEvent } from './validation';

/**
 * Everything that happens to an accepted event: enrichment (ASN, reverse DNS, referral,
 * signature), classification, storage, session judgment and the review queue.
 *
 * The ingestion route validates and authenticates, then either calls processEvent in the
 * request (inline mode, the default) or hands the job to a queue whose worker calls it
 * (queue mode). A job carries the visitor's unmasked IP, because the network checks need
 * it; the address is masked before anything is stored.
 */
export interface IngestJob {
  requestId: string;
  site: { id: string; domain?: string | null; isDemo: boolean };
  /** True when the caller presented a valid API key (a server-side integration). */
  keyed: boolean;
  payload: ValidatedIngestEvent;
  /** Visitor IP, unmasked. Empty when unknown. */
  clientIp: string;
  /** Visitor headers: forwarded ones for a keyed caller, the request's own ones otherwise. */
  headerRecord?: Record<string, string>;
  idempotencyKey?: string;
}

export interface ProcessedEvent {
  eventId: string;
  isDuplicate: boolean;
  actorType: string;
  verificationStatus: string;
  category: string;
  confidence: number;
  confidenceType?: string;
  decidedBy?: string;
  referralType?: string;
  clientOs?: string;
  inAppBrowser: boolean;
  inAppName?: string;
  vendorId?: string;
  agentMode?: string;
  signatureStatus?: string;
  signatureAgent?: string;
  edgeSource?: string;
  session?: SessionAttachResult;
}

export async function processEvent(job: IngestJob): Promise<ProcessedEvent> {
  const { site, payload, headerRecord, idempotencyKey, keyed, requestId } = job;
  const clientIp = job.clientIp;

  // Server-side enrichment (ASN, reverse DNS, referral), then authoritative classification
  const classStart = performance.now();
  const facts = await knownFactsStore.get();
  const { enrichment, network, referral } = await enrichRequest({
    userAgent: payload.userAgent,
    ip: clientIp || undefined,
    referer: payload.referer,
    utmSource: payload.utmSource,
    siteHost: site.domain || undefined,
    appPackage: readHeader(headerRecord, 'x-requested-with') || undefined,
    signed: keyed
      ? {
          headers: headerRecord,
          authority: readHeader(headerRecord, 'host') || site.domain || undefined,
          method: payload.method,
          path: payload.path,
          atMs: payload.timestamp ? Date.parse(String(payload.timestamp)) || undefined : undefined,
          eventId: idempotencyKey,
        }
      : undefined,
    facts,
    // Edge fingerprints are trusted only from an authenticated integration (a CDN rule
    // or the Cloudflare Worker sets them; the visitor cannot send an API key).
    edge: keyed ? parseEdgeFromRecord(headerRecord) : undefined,
  });
  const meta = {
    userAgent: payload.userAgent,
    ip: clientIp || undefined,
    method: payload.method,
    path: payload.path,
    headers: headerRecord,
    clientSignals: payload.clientSignals,
    enrichment,
  };
  let classification: ClassificationResult = TrafficClassifier.classify(meta, facts);

  // Layer 4: decision model, off by default and in shadow mode when on (DEC-039). It is asked
  // only about requests the fast path and hard evidence left open, and never blocks ingestion:
  // an error or a timeout leaves the evidence-scoring label.
  const decision = getDecisionConfig();
  // A retry of an event already stored is dropped as a duplicate below, so the model is not
  // asked (a remote model is billed per call and receives visitor data).
  if (
    decision &&
    classification.decidedBy === 'evidence_scoring' &&
    inDecisionScope(decision.scope, { hasSensorSignals: !!payload.clientSignals, networkType: network.networkType }) &&
    !(idempotencyKey && (await dbStore.hasEvent(site.id, idempotencyKey)))
  ) {
    const input = buildDecisionInput(meta, facts, { networkType: network.networkType });
    if (!input.hardEvidence) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), decision.timeoutMs);
      try {
        const answer = await decision.backend.decide(input, ctl.signal);
        classification = applyModelDecision(classification, meta, facts, answer, decision.mode, input.hardEvidence, {
          calibratedConfidence: decision.calibratedConfidence,
        });
        metricsRegistry.recordDecisionModel(classification.modelDecision?.applied ? 'applied' : 'not_applied', answer.latencyMs);
      } catch (err) {
        metricsRegistry.recordDecisionModel(ctl.signal.aborted ? 'timeout' : 'error');
        logger.warn('Decision model failed; the evidence-scoring label stands', { requestId, error: err instanceof Error ? err.message : String(err) });
      } finally {
        clearTimeout(timer);
      }
    }
  }
  metricsRegistry.recordClassificationLatencyMs(performance.now() - classStart);
  const env = classification.clientEnvironment;

  // Privacy-preserving IP masking before persistence
  const maskedIp = maskIpAddress(clientIp);

  // Persist
  const dbStart = performance.now();
  const { event, isDuplicate } = await dbStore.recordEvent({
    siteId: site.id,
    idempotencyKey,
    timestamp: payload.timestamp,
    path: payload.path,
    method: payload.method,
    actorType: classification.actorType,
    actorName: classification.actorName,
    activityType: classification.activityType,
    verificationStatus: classification.verificationStatus,
    confidence: classification.confidence,
    evidence: JSON.stringify(classification.evidence),
    trafficCategory: classification.category,
    botIdentifier: classification.botIdentifier,
    actorFamily: classification.actorFamily,
    intent: classification.intent,
    verifiedOrigin: classification.verifiedOrigin,
    userAgent: payload.userAgent,
    ip: maskedIp,
    referer: payload.referer,
    statusCode: payload.statusCode,
    durationMs: payload.durationMs,
    clientHints: payload.clientSignals,
    isDemo: site.isDemo,
    referralType: referral.type,
    referralSource: referral.source,
    asn: network.asn,
    networkType: network.networkType,
    scores: classification.scores,
    clientOs: env?.os,
    clientBrowser: env?.browser,
    clientMobile: env?.mobile,
    inAppBrowser: env?.inApp ?? false,
    inAppName: env?.app,
    vendorId: classification.vendorId,
    agentMode: classification.agentMode,
    signatureAgent: enrichment.signature?.agent,
    signatureStatus: enrichment.signature?.status,
    edgeSource: enrichment.edge?.source,
    ja4: enrichment.edge?.ja4,
    ja3: enrichment.edge?.ja3,
    h2Fingerprint: enrichment.edge?.h2,
    tlsVersion: enrichment.edge?.tlsVersion,
    alpn: enrichment.edge?.alpn,
    integrationTier: integrationTierFor(keyed, enrichment.edge),
    modelName: classification.modelDecision?.model,
    modelTop: classification.modelDecision?.top,
    modelProbs: classification.modelDecision?.probabilities,
    modelApplied: classification.modelDecision?.applied,
    modelCalibrated: classification.modelDecision?.calibrated,
    confidenceType: classification.confidenceType,
  });
  metricsRegistry.recordDbLatencyMs(performance.now() - dbStart);

  // Layer 3: put the event in its session and revise the session label.
  // A failure here never fails ingestion; the event is already stored.
  let session: SessionAttachResult | undefined;
  if (!isDuplicate) {
    try {
      session = await attachToSession(event);
    } catch (err) {
      logger.warn('Session update failed', { requestId, error: err instanceof Error ? err.message : String(err) });
    }
    // Review queue: count unsure identifiers and sessions. Never fails ingestion.
    try {
      await recordForReview(event, session);
    } catch (err) {
      logger.warn('Review queue update failed', { requestId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  metricsRegistry.recordIngestRequest(isDuplicate ? 'duplicate' : 'success', classification.actorType);

  const result: ProcessedEvent = {
    eventId: event.id,
    isDuplicate,
    actorType: classification.actorType,
    verificationStatus: classification.verificationStatus,
    category: classification.category,
    confidence: classification.confidence,
    confidenceType: classification.confidenceType,
    decidedBy: classification.decidedBy,
    referralType: referral.type,
    clientOs: env?.os,
    inAppBrowser: env?.inApp ?? false,
    inAppName: env?.app,
    vendorId: classification.vendorId,
    agentMode: classification.agentMode,
    signatureStatus: enrichment.signature?.status,
    signatureAgent: enrichment.signature?.agent,
    edgeSource: enrichment.edge?.source,
    session,
  };

  // Optional analytics copy (masked IP only), and a live-update notice. Never fail ingestion.
  if (!isDuplicate) {
    publishEventStored(site.id);
    try {
      getClickHouseSink()?.add(rowFromEvent(event as Parameters<typeof rowFromEvent>[0], result));
    } catch (err) {
      logger.warn('ClickHouse enqueue failed', { requestId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return result;
}
