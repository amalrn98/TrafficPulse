import { createHash } from 'node:crypto';
import { ActorType, classifySession, ClientTelemetrySignals, NO_BEACON_DELAY_MS, sessionInteraction, SESSION_EVENT_LIMIT, SessionEventInput, SessionResult } from '@trafficpulse/classifier';
import { logger } from './logger';
import { prisma } from './prisma';

/**
 * Layer 3 storage: groups events into sessions and keeps a session label that is revised
 * as requests arrive. Request labels are never changed.
 *
 * A session is the requests of one site with the same masked IP and User-Agent, with no
 * gap over SESSION_GAP_MS. The key is a hash of values the event already stores, so
 * sessions add no new identifier and set no cookie.
 */

export const SESSION_GAP_MS = 30 * 60 * 1000;
/** Revisions kept per session (the count keeps growing). */
export const MAX_REVISIONS = 20;
const SENSOR_CACHE_MS = 5 * 60 * 1000;

export interface SessionRevision {
  at: string;
  from: string;
  to: string;
  evidence: string[];
}

export interface SessionAttachResult {
  sessionId: string;
  actorType: ActorType;
  confidence: number;
  revised: boolean;
  eventCount: number;
}

export function sessionKey(siteId: string, maskedIp: string | null | undefined, userAgent: string): string {
  return createHash('sha256').update(`${siteId}\n${maskedIp || ''}\n${userAgent}`).digest('hex');
}

/** Builds the input classifySession needs from a stored event row. */
export function toSessionInput(e: {
  timestamp: Date;
  path: string;
  actorType: string;
  verificationStatus: string;
  confidence: number;
  scores: string | null;
  clientHints: string | null;
  agentMode?: string | null;
  networkType?: string | null;
}): SessionEventInput {
  const hints = parseJson<Record<string, unknown>>(e.clientHints);
  return {
    timestamp: e.timestamp.getTime(),
    path: e.path,
    actorType: e.actorType as SessionEventInput['actorType'],
    verificationStatus: e.verificationStatus as SessionEventInput['verificationStatus'],
    confidence: e.confidence,
    scores: parseJson<SessionEventInput['scores']>(e.scores) || undefined,
    agentMode: e.agentMode,
    networkType: e.networkType,
    ranJs: !!hints,
    // Shared rule: a scripted pointer path is not interaction, and interaction counts as observed only when behaviour fields were sent
    ...sessionInteraction(hints ? (hints as ClientTelemetrySignals) : undefined),
  };
}

/** Appends a revision when the label changes. Pure, so it can be unit tested. */
export function reviseSession(
  previous: { actorType: string; eventCount: number; revisions: SessionRevision[] },
  next: Pick<SessionResult, 'actorType' | 'evidence'>,
  at: Date
): { revised: boolean; revisions: SessionRevision[] } {
  if (previous.eventCount === 0 || previous.actorType === next.actorType) {
    return { revised: false, revisions: previous.revisions };
  }
  const revisions = [...previous.revisions, { at: at.toISOString(), from: previous.actorType, to: next.actorType, evidence: next.evidence }];
  return { revised: true, revisions: revisions.slice(-MAX_REVISIONS) };
}

const sensorCache = new Map<string, { value: boolean; at: number }>();

/**
 * Whether the site sent browser-sensor events with a visitor IP in the last day (cached for
 * five minutes). Sensor events without an IP cannot join the visitor's middleware session, so
 * on such a site a session with no JS page views says nothing about the visitor.
 */
async function siteHasSensor(siteId: string): Promise<boolean> {
  const hit = sensorCache.get(siteId);
  if (hit && Date.now() - hit.at < SENSOR_CACHE_MS) return hit.value;
  const found = await prisma.event.findFirst({
    where: { siteId, clientHints: { not: null }, ip: { not: null }, timestamp: { gte: new Date(Date.now() - 24 * 3600 * 1000) } },
    select: { id: true },
  });
  sensorCache.set(siteId, { value: !!found, at: Date.now() });
  if (sensorCache.size > 10_000) sensorCache.clear();
  return !!found;
}

/** Runs functions one after another per key (a promise chain), so work on one key never overlaps. */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<unknown>>();

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const result = previous.then(fn, fn);
    const tail = result.catch(() => undefined);
    this.tails.set(key, tail);
    try {
      return await result;
    } finally {
      // Drop the entry once nothing newer is queued behind it
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}

const sessionMutex = new KeyedMutex();

type SessionDb = Pick<typeof prisma, 'session' | 'event'>;
type SessionRow = Awaited<ReturnType<typeof prisma.session.create>>;

function usesPostgres(): boolean {
  return /^postgres(ql)?:/i.test(process.env.DATABASE_URL || '');
}

async function findOrCreateSession(db: SessionDb, event: { siteId: string; isDemo: boolean }, key: string, ts: Date): Promise<SessionRow> {
  const found = await db.session.findFirst({
    where: {
      siteId: event.siteId,
      key,
      isDemo: event.isDemo,
      lastSeen: { gte: new Date(ts.getTime() - SESSION_GAP_MS) },
      firstSeen: { lte: new Date(ts.getTime() + SESSION_GAP_MS) },
    },
    orderBy: { lastSeen: 'desc' },
  });
  if (found) return found;
  return db.session.create({ data: { siteId: event.siteId, key, firstSeen: ts, lastSeen: ts, isDemo: event.isDemo } });
}

/**
 * Runs fn with the session key locked, so two events of one visitor never overlap: not when
 * the session is found or opened (DEC-034), and not when its label and revisions are read and
 * written back. The window rolls, so a unique constraint does not fit. Inside one process a
 * keyed mutex orders the calls. On PostgreSQL fn also runs in one transaction behind a
 * transaction-level advisory lock on the key, which orders it across server instances.
 * SQLite has one writer, so the mutex is enough.
 */
function withSessionLock<T>(key: string, fn: (db: SessionDb) => Promise<T>): Promise<T> {
  return sessionMutex.run(key, async () => {
    if (!usesPostgres()) return fn(prisma);
    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
      return fn(tx as unknown as SessionDb);
    });
  });
}

/** Finds the open session of a visitor or opens one, under the session lock. */
export function findOrCreateSessionSerialized(event: { siteId: string; isDemo: boolean }, key: string, ts: Date): Promise<SessionRow> {
  return withSessionLock(key, (db) => findOrCreateSession(db, event, key, ts));
}

/**
 * Puts a stored event into its session, then re-labels the session from its recent
 * requests, all under the session lock (see above). An event with no IP gets a session of
 * its own: keyed by site and User-Agent alone, it would merge every visitor with the same
 * browser.
 */
export async function attachToSession(event: {
  id: string;
  siteId: string;
  timestamp: string | Date;
  ip?: string | null;
  userAgent: string;
  isDemo: boolean;
}): Promise<SessionAttachResult> {
  const ts = new Date(event.timestamp);
  const hasUsableIp = !!event.ip && event.ip !== 'masked';
  const key = hasUsableIp ? sessionKey(event.siteId, event.ip, event.userAgent) : sessionKey(event.siteId, `event:${event.id}`, event.userAgent);
  const hasSensor = await siteHasSensor(event.siteId);
  return withSessionLock(key, async (db) => {
    const session = await findOrCreateSession(db, event, key, ts);
    await db.event.update({ where: { id: event.id }, data: { sessionId: session.id } });
    return judgeSession(db, session, hasSensor, ts);
  });
}

/** Labels a session again from its recent events and stores the result. Call under the session lock. */
async function judgeSession(db: SessionDb, session: SessionRow, hasSensor: boolean, ts: Date, now?: number): Promise<SessionAttachResult> {
  {
    const rows = await db.event.findMany({
      where: { sessionId: session.id },
      orderBy: { timestamp: 'desc' },
      take: SESSION_EVENT_LIMIT,
      select: { timestamp: true, path: true, actorType: true, verificationStatus: true, confidence: true, scores: true, clientHints: true, agentMode: true, networkType: true },
    });
    const result = classifySession(rows.map(toSessionInput), { siteHasSensor: hasSensor, now });

    const { revised, revisions } = reviseSession(
      { actorType: session.actorType, eventCount: session.eventCount, revisions: parseJson<SessionRevision[]>(session.revisions) || [] },
      result,
      ts
    );
    const eventCount = await db.event.count({ where: { sessionId: session.id } });
    await db.session.update({
      where: { id: session.id },
      data: {
        firstSeen: ts < session.firstSeen ? ts : session.firstSeen,
        lastSeen: ts > session.lastSeen ? ts : session.lastSeen,
        eventCount,
        actorType: result.actorType,
        confidence: result.confidence,
        decidedBy: result.decidedBy,
        scores: JSON.stringify(result.scores),
        evidence: JSON.stringify(result.evidence),
        revisions: JSON.stringify(revisions),
        revisionCount: session.revisionCount + (revised ? 1 : 0),
      },
    });
    return { sessionId: session.id, actorType: result.actorType, confidence: result.confidence, revised, eventCount };
  }
}

/** Quiet sessions are checked again for this long after their last request. */
export const QUIET_WINDOW_MS = 10 * 60 * 1000;

/**
 * Judges sessions again once they have gone quiet, for evidence that only shows after a delay:
 * a page view on a hosting network whose sensor beacon never came (DEC-046). Picks recent
 * sessions on a data centre or VPN network with no sensor event and a label that the evidence
 * can still change. Each runs under its session lock with the current time. Returns the number
 * of sessions whose label changed.
 */
export async function rejudgeQuietSessions(now = Date.now()): Promise<number> {
  const candidates = await prisma.session.findMany({
    where: {
      isDemo: false,
      lastSeen: { gte: new Date(now - QUIET_WINDOW_MS), lte: new Date(now - NO_BEACON_DELAY_MS) },
      actorType: { in: ['human_browser', 'unknown'] },
      eventCount: { lte: 20 },
      OR: [
        { evidence: null },
        { NOT: { evidence: { contains: 'session:no_beacon_hosted' } } },
      ],
      AND: [{ events: { none: { clientHints: { not: null } } } }, { events: { some: { networkType: { in: ['datacenter', 'vpn_proxy'] } } } }],
    },
    take: 500,
    orderBy: { lastSeen: 'desc' },
  });
  let changed = 0;
  for (const c of candidates) {
    if (!(await siteHasSensor(c.siteId))) continue;
    const r = await withSessionLock(c.key, async (db) => {
      const fresh = await db.session.findUnique({ where: { id: c.id } });
      return fresh ? judgeSession(db, fresh, true, fresh.lastSeen, now) : undefined;
    });
    if (r?.revised) changed++;
  }
  return changed;
}

/** Runs rejudgeQuietSessions on a timer (every 30 seconds by default). Safe in several processes. */
export function startSessionSweep(intervalSec = 30): () => void {
  const safeIntervalSec = Number.isFinite(intervalSec) && intervalSec >= 1 ? intervalSec : 30;
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const changed = await rejudgeQuietSessions();
      if (changed) logger.info('Quiet sessions judged again', { changed });
    } catch (err) {
      logger.error('Session sweep failed', { error: err instanceof Error ? err.message : String(err) });
    } finally {
      running = false;
    }
  }, safeIntervalSec * 1000);
  timer.unref?.();
  return () => clearInterval(timer);
}

export interface SessionOverview {
  total: number;
  mix: Record<string, number>;
  /** Sessions whose label changed at least once. */
  revised: number;
  recentRevisions: Array<{ sessionId: string; from: string; to: string; at: string; eventCount: number }>;
}

export async function getSessionOverview(siteId: string | undefined, isDemo: boolean, since: Date): Promise<SessionOverview> {
  const where: Record<string, unknown> = { isDemo, lastSeen: { gte: since } };
  if (siteId) where.siteId = siteId;
  const [grouped, revised, recent] = await Promise.all([
    prisma.session.groupBy({ by: ['actorType'], where, _count: { id: true } }),
    prisma.session.count({ where: { ...where, revisionCount: { gt: 0 } } }),
    prisma.session.findMany({
      where: { ...where, revisionCount: { gt: 0 } },
      orderBy: { lastSeen: 'desc' },
      take: 5,
      select: { id: true, revisions: true, eventCount: true },
    }),
  ]);
  const mix: Record<string, number> = {};
  let total = 0;
  for (const g of grouped) {
    mix[g.actorType] = g._count.id;
    total += g._count.id;
  }
  const recentRevisions = recent.flatMap((s) => {
    const last = (parseJson<SessionRevision[]>(s.revisions) || []).slice(-1)[0];
    return last ? [{ sessionId: s.id, from: last.from, to: last.to, at: last.at, eventCount: s.eventCount }] : [];
  });
  return { total, mix, revised, recentRevisions };
}

function parseJson<T>(s: string | null | undefined): T | null {
  if (!s) return null;
  try {
    return JSON.parse(s) as T;
  } catch {
    return null;
  }
}
