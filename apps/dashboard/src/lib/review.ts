import { parseKnownFact } from '@trafficpulse/classifier';
import { ACTOR_TYPES_FOR_REVIEW, ReviewKind } from './review-types';
import { prisma } from './prisma';
import type { StoredEvent } from './db';
import type { SessionAttachResult } from './sessions';

export { ACTOR_TYPES_FOR_REVIEW };
export type { ReviewKind };

/**
 * Review queue (README "Review queue and learning loop").
 *
 * Collects cases the classifier could not settle, for a person to label:
 *   - user_agent: a non-browser User-Agent that matched no rule and was left unknown or
 *     scored with low confidence. Browser User-Agents are never queued: thousands of
 *     people share each one, so labelling the string would label them all.
 *   - asn: a data centre network whose requests were left unknown.
 *   - session: a session with several requests whose label is unknown or low-confidence.
 *
 * Identifiers are counted as candidates first and only enter the queue after
 * REVIEW_MIN_COUNT requests. Each site has a cap on queued items and on candidates, so
 * random or rotating User-Agents cannot flood the table.
 *
 * An approved identifier becomes a known fact (source "review_queue"), so layer 1
 * recognises it next time. Every approved item, sessions included, is exported as a
 * labelled example for the decision model.
 */

function positiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export const REVIEW_MIN_COUNT = positiveInt(process.env.REVIEW_MIN_COUNT, 5);
export const REVIEW_QUEUE_CAP = positiveInt(process.env.REVIEW_QUEUE_CAP, 200);
export const REVIEW_CANDIDATE_CAP = positiveInt(process.env.REVIEW_CANDIDATE_CAP, 1000);
export const REVIEW_SESSION_MIN_EVENTS = 3;
export const REVIEW_SESSION_MAX_CONFIDENCE = 0.5;
/** Requests at or below this confidence are unsure for identifier candidates. */
export const REVIEW_EVENT_MAX_CONFIDENCE = 0.6;
export const REVIEW_SAMPLE_LIMIT = 5;
const MAX_KEY_LENGTH = 300;

export type ReviewStatus = 'collecting' | 'pending' | 'approved' | 'rejected';

export interface ReviewCandidate {
  kind: ReviewKind;
  key: string;
  /** Suggested known-fact value, e.g. the product token of a User-Agent. */
  suggestedValue?: string;
}

/** The parts of an event kept as a review sample and as a labelled example. No IP. */
export interface ReviewSample {
  eventId: string;
  timestamp: string;
  path: string;
  method: string;
  userAgent: string;
  actorType: string;
  confidence: number;
  verificationStatus: string;
  evidence: string[];
  scores: Record<string, number> | null;
  networkType: string | null;
  asn: number | null;
  referralType: string | null;
  clientOs: string | null;
  clientBrowser: string | null;
  ja4: string | null;
  tlsVersion: string | null;
}

function parseEvidence(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** Product token of a User-Agent, e.g. "Bytespider" from "Bytespider/1.0 (+https://...)". */
export function suggestUaToken(ua: string): string | undefined {
  const first = /^\s*([A-Za-z][A-Za-z0-9._-]{3,60})\//.exec(ua);
  if (first && !/^(mozilla|opera)$/i.test(first[1])) return first[1];
  const compatible = /\bcompatible;\s*([A-Za-z][A-Za-z0-9._-]{3,60})\//.exec(ua);
  return compatible ? compatible[1] : undefined;
}

/** Which review items an event (and its session) should count toward. Pure. */
export function reviewCandidates(event: Pick<StoredEvent, 'actorType' | 'confidence' | 'evidence' | 'userAgent' | 'asn' | 'networkType' | 'verifiedOrigin'> & { ja4?: string | null; ja3?: string | null }, session?: Pick<SessionAttachResult, 'sessionId' | 'actorType' | 'confidence'> & { eventCount?: number }): ReviewCandidate[] {
  const out: ReviewCandidate[] = [];
  const evidence = parseEvidence(event.evidence);
  const unsure = event.actorType === 'unknown' || event.confidence <= REVIEW_EVENT_MAX_CONFIDENCE;

  if (!event.verifiedOrigin && unsure && evidence.includes('non_browser_unrecognized_signature') && event.userAgent.trim()) {
    const key = event.userAgent.trim().slice(0, MAX_KEY_LENGTH);
    out.push({ kind: 'user_agent', key, suggestedValue: suggestUaToken(key) });
  }
  if (!event.verifiedOrigin && event.actorType === 'unknown' && event.networkType === 'datacenter' && typeof event.asn === 'number' && event.asn > 0) {
    out.push({ kind: 'asn', key: String(event.asn), suggestedValue: String(event.asn) });
  }
  // A fingerprint is queued under the same rule as a User-Agent (DEC-016): the request is
  // unsure and either has a non-browser User-Agent or comes from a data centre network.
  // A fingerprint shared by a whole browser family is never queued, so it cannot flood
  // the queue. JA4 is the key. A JA3 hash is used only when no JA4 was sent.
  const fingerprint = event.ja4 || event.ja3;
  if (
    fingerprint &&
    !event.verifiedOrigin &&
    unsure &&
    (evidence.includes('non_browser_unrecognized_signature') || event.networkType === 'datacenter')
  ) {
    out.push({ kind: 'tls_fingerprint', key: fingerprint, suggestedValue: fingerprint });
  }
  if (session && (session.eventCount ?? 0) >= REVIEW_SESSION_MIN_EVENTS && (session.actorType === 'unknown' || session.confidence <= REVIEW_SESSION_MAX_CONFIDENCE)) {
    out.push({ kind: 'session', key: session.sessionId });
  }
  return out;
}

export function sampleFromEvent(e: StoredEvent): ReviewSample {
  return {
    eventId: e.id,
    timestamp: e.timestamp,
    path: e.path.slice(0, 200),
    method: e.method,
    userAgent: e.userAgent.slice(0, MAX_KEY_LENGTH),
    actorType: e.actorType,
    confidence: e.confidence,
    verificationStatus: e.verificationStatus,
    evidence: parseEvidence(e.evidence).slice(0, 30),
    scores: e.scores ?? null,
    networkType: e.networkType ?? null,
    asn: e.asn ?? null,
    referralType: e.referralType ?? null,
    clientOs: e.clientOs ?? null,
    clientBrowser: e.clientBrowser ?? null,
    ja4: e.ja4 ?? null,
    tlsVersion: e.tlsVersion ?? null,
  };
}

/** Next status of an item after one more sighting. Pure. */
export function nextStatus(current: ReviewStatus, count: number, kind: ReviewKind, queued: number): ReviewStatus {
  if (current !== 'collecting') return current;
  const threshold = kind === 'session' ? 1 : REVIEW_MIN_COUNT;
  if (count < threshold) return 'collecting';
  return queued < REVIEW_QUEUE_CAP ? 'pending' : 'collecting';
}

function parseSamples(raw: string | null): ReviewSample[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/**
 * Counts an ingested event toward its review items. Called after the event and its
 * session are stored. Failures are logged by the caller and never fail ingestion.
 */
export async function recordForReview(event: StoredEvent, session?: SessionAttachResult & { eventCount?: number }): Promise<number> {
  const candidates = reviewCandidates(event, session);
  if (!candidates.length) return 0;
  const ts = new Date(event.timestamp);
  const sample = sampleFromEvent(event);
  let changed = 0;

  for (const c of candidates) {
    const updated = await prisma.$transaction(async (tx) => {
      const existing = await tx.reviewItem.findUnique({
        where: { siteId_kind_key: { siteId: event.siteId, kind: c.kind, key: c.key } },
      });
      if (existing) {
        if (existing.status === 'approved' || existing.status === 'rejected') {
          await tx.reviewItem.update({
            where: { id: existing.id },
            data: { count: { increment: 1 }, lastSeen: ts },
          });
          return false;
        }
        const count =
          c.kind === 'session'
            ? Math.max(existing.count, session?.eventCount ?? existing.count)
            : existing.count + 1;
        let status = existing.status as ReviewStatus;
        if (status === 'collecting') {
          const queued = await tx.reviewItem.count({ where: { siteId: event.siteId, status: 'pending' } });
          status = nextStatus(status, count, c.kind, queued);
        }
        const samples = parseSamples(existing.samples);
        if (samples.length < REVIEW_SAMPLE_LIMIT) samples.push(sample);
        await tx.reviewItem.update({
          where: { id: existing.id },
          data: {
            count: c.kind === 'session' ? count : { increment: 1 },
            lastSeen: ts,
            status,
            currentLabel: c.kind === 'session' ? session?.actorType ?? event.actorType : event.actorType,
            confidence: c.kind === 'session' ? session?.confidence ?? event.confidence : event.confidence,
            samples: JSON.stringify(samples),
          },
        });
        return true;
      }

      const totalCandidates = await tx.reviewItem.count({
        where: { siteId: event.siteId, status: { in: ['collecting', 'pending'] } },
      });
      if (totalCandidates >= REVIEW_CANDIDATE_CAP) return false;
      const count = c.kind === 'session' ? session?.eventCount ?? 1 : 1;
      const queued = await tx.reviewItem.count({ where: { siteId: event.siteId, status: 'pending' } });
      await tx.reviewItem.create({
        data: {
          siteId: event.siteId,
          kind: c.kind,
          key: c.key,
          status: nextStatus('collecting', count, c.kind, queued),
          count,
          firstSeen: ts,
          lastSeen: ts,
          currentLabel: c.kind === 'session' ? session?.actorType ?? event.actorType : event.actorType,
          confidence: c.kind === 'session' ? session?.confidence ?? event.confidence : event.confidence,
          suggestedValue: c.suggestedValue ?? null,
          samples: JSON.stringify([sample]),
          isDemo: event.isDemo,
        },
      });
      return true;
    }).catch((err: unknown) => {
      if ((err as { code?: string })?.code === 'P2002') return false;
      throw err;
    });
    if (updated) changed++;
  }
  return changed;
}

export interface ReviewItemView {
  id: string;
  siteId: string;
  kind: ReviewKind;
  key: string;
  status: ReviewStatus;
  count: number;
  firstSeen: string;
  lastSeen: string;
  currentLabel: string;
  confidence: number;
  suggestedValue: string | null;
  samples: ReviewSample[];
  label: { actorType: string; actorName: string | null; actorFamily: string | null; intent: string | null } | null;
  knownFactId: string | null;
  reviewedAt: string | null;
  note: string | null;
}

type ReviewRow = Awaited<ReturnType<typeof prisma.reviewItem.findFirst>> & {};

export function toView(r: NonNullable<ReviewRow>): ReviewItemView {
  return {
    id: r.id,
    siteId: r.siteId,
    kind: r.kind as ReviewKind,
    key: r.key,
    status: r.status as ReviewStatus,
    count: r.count,
    firstSeen: r.firstSeen.toISOString(),
    lastSeen: r.lastSeen.toISOString(),
    currentLabel: r.currentLabel,
    confidence: r.confidence,
    suggestedValue: r.suggestedValue,
    samples: parseSamples(r.samples),
    label: r.labelActorType
      ? { actorType: r.labelActorType, actorName: r.labelActorName, actorFamily: r.labelActorFamily, intent: r.labelIntent }
      : null,
    knownFactId: r.knownFactId,
    reviewedAt: r.reviewedAt ? r.reviewedAt.toISOString() : null,
    note: r.note,
  };
}

/** Counts by status for one site (or all sites), for the dashboard. */
export async function getReviewSummary(siteId: string | undefined, isDemo: boolean): Promise<{ pending: number; approved: number; rejected: number; collecting: number }> {
  const where: Record<string, unknown> = { isDemo };
  if (siteId) where.siteId = siteId;
  const grouped = await prisma.reviewItem.groupBy({ by: ['status'], where, _count: { id: true } });
  const out = { pending: 0, approved: 0, rejected: 0, collecting: 0 };
  for (const g of grouped) {
    if (g.status in out) out[g.status as keyof typeof out] = g._count.id;
  }
  return out;
}

/**
 * One labelled example per approved item, for training and testing the decision model.
 * The samples carry the request features and the classifier's answer at the time. The
 * label is the reviewer's.
 */
export function toLabeledExample(v: ReviewItemView): Record<string, unknown> {
  return {
    schema: 'trafficpulse.review.label/1',
    source: 'review_queue',
    reviewItemId: v.id,
    siteId: v.siteId,
    kind: v.kind,
    key: v.kind === 'session' ? undefined : v.key,
    label: v.label,
    reviewedAt: v.reviewedAt,
    requestCount: v.count,
    samples: v.samples,
  };
}

export interface ReviewDecision {
  action: 'approve' | 'reject';
  actorType?: string;
  actorName?: string;
  actorFamily?: string;
  intent?: string;
  /** Known-fact value for an approved User-Agent: a token found in the User-Agent. Defaults to the suggestion. */
  factValue?: string;
  note?: string;
}

export type DecisionResult =
  | { ok: true; item: ReviewItemView; knownFact?: { id: string; kind: string; value: string } }
  | { ok: false; status: number; error: string };

/**
 * Applies a reviewer's decision. Approving a User-Agent or network writes a known fact
 * (validated by parseKnownFact, the same check as the admin API), so the next request is
 * labelled on the fast path. Sessions are labels only.
 */
export async function decideReviewItem(id: string, d: ReviewDecision, deps: { reloadFacts: () => Promise<void> }): Promise<DecisionResult> {
  if (d.action !== 'approve' && d.action !== 'reject') {
    return { ok: false, status: 400, error: 'action must be approve or reject' };
  }
  const note = typeof d.note === 'string' ? d.note.slice(0, 500) : undefined;

  let data: Record<string, unknown> | undefined;
  let actorType = '';
  if (d.action === 'approve') {
    actorType = String(d.actorType || '');
    if (!(ACTOR_TYPES_FOR_REVIEW as readonly string[]).includes(actorType)) {
      return { ok: false, status: 400, error: `actorType must be one of ${ACTOR_TYPES_FOR_REVIEW.join(', ')}` };
    }
    data = { actorType, actorName: String(d.actorName || '').trim() };
    if (d.actorFamily) data.actorFamily = d.actorFamily;
    if (d.intent) data.intent = d.intent;
  }

  const txResult = await prisma.$transaction(async (tx): Promise<DecisionResult> => {
    const item = await tx.reviewItem.findUnique({ where: { id } });
    if (!item) return { ok: false, status: 404, error: 'Not found' };
    if (item.status !== 'pending' && item.status !== 'collecting') {
      return { ok: false, status: 409, error: `Review item is already ${item.status}` };
    }

    if (d.action === 'reject') {
      const updated = await tx.reviewItem.update({
        where: { id },
        data: {
          status: 'rejected',
          labelActorType: null,
          labelActorName: null,
          labelActorFamily: null,
          labelIntent: null,
          reviewedAt: new Date(),
          note: note ?? item.note,
        },
      });
      return { ok: true, item: toView(updated) };
    }

    let knownFact: { id: string; kind: string; value: string } | undefined;
    if (item.kind === 'user_agent' || item.kind === 'asn' || item.kind === 'tls_fingerprint') {
      const kind = item.kind === 'asn' ? 'asn' : item.kind === 'tls_fingerprint' ? 'tls_fingerprint' : 'user_agent_token';
      const value = item.kind === 'asn' || item.kind === 'tls_fingerprint' ? item.key : String(d.factValue || item.suggestedValue || '').trim();
      if (item.kind === 'user_agent' && (!value || !item.key.toLowerCase().includes(value.toLowerCase()))) {
        return { ok: false, status: 400, error: 'factValue must be a token that appears in the User-Agent' };
      }
      const parsed = parseKnownFact({ kind, value, data: data!, source: 'review_queue' });
      if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };
      const fact = await tx.knownFact.upsert({
        where: { kind_value: { kind, value: parsed.key } },
        create: { kind, value: parsed.key, data: JSON.stringify(data!), source: 'review_queue', enabled: true },
        update: { data: JSON.stringify(data!), source: 'review_queue', enabled: true },
      });
      knownFact = { id: fact.id, kind, value: parsed.key };
    } else {
      // Sessions become labels only. Validate the label with parseKnownFact.
      const parsed = parseKnownFact({ kind: 'user_agent_token', value: 'session-label', data: data!, source: 'review_queue' });
      if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };
    }

    const updated = await tx.reviewItem.update({
      where: { id },
      data: {
        status: 'approved',
        labelActorType: actorType,
        labelActorName: data!.actorName as string,
        labelActorFamily: (d.actorFamily as string) || null,
        labelIntent: (d.intent as string) || null,
        knownFactId: knownFact?.id ?? item.knownFactId,
        reviewedAt: new Date(),
        note: note ?? item.note,
      },
    });
    return { ok: true, item: toView(updated), knownFact };
  });

  if (txResult.ok && txResult.knownFact) await deps.reloadFacts();
  return txResult;
}
