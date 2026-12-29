import { NextRequest, NextResponse } from 'next/server';
import { authorize, audit, denied, roleAllows } from '@/lib/access';
import { prisma } from '@/lib/prisma';
import { knownFactsStore } from '@/lib/known-facts-store';
import { logger } from '@/lib/logger';
import { decideReviewItem, getReviewSummary, toView, ReviewDecision } from '@/lib/review';
import { REVIEW_KINDS } from '@/lib/review-types';

/** Review item kinds whose approval writes a known fact. */
const FACT_ITEM_KINDS = ['user_agent', 'asn', 'tls_fingerprint'];

/**
 * Review queue.
 *
 * GET  /api/v1/admin/review?siteId=...&status=pending&kind=user_agent&limit=50
 * POST /api/v1/admin/review  { id, action: 'approve' | 'reject', actorType, actorName, actorFamily?, intent?, factValue?, note? }
 *
 * Approving a User-Agent or network adds a known fact (source "review_queue").
 * Needs the analyst role (DEC-042). A site-scoped token must name its site.
 */

const STATUSES = ['collecting', 'pending', 'approved', 'rejected'];

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const siteId = searchParams.get('siteId') || undefined;
  const auth = await authorize(req, 'review:read', { siteId: siteId ?? null });
  if (!auth.ok) return denied(auth);
  if (!siteId && auth.principal.siteIds) return NextResponse.json({ error: 'siteId is required for a site-scoped token' }, { status: 400 });
  try {
    const status = searchParams.get('status') || 'pending';
    const kind = searchParams.get('kind');
    const isDemo = searchParams.get('demo') === 'true';
    if (!STATUSES.includes(status)) return NextResponse.json({ error: 'Invalid status', statuses: STATUSES }, { status: 400 });
    if (kind && !(REVIEW_KINDS as readonly string[]).includes(kind)) return NextResponse.json({ error: 'Invalid kind', kinds: REVIEW_KINDS }, { status: 400 });
    const rawLimit = searchParams.get('limit');
    let limit = 50;
    if (rawLimit !== null && rawLimit !== '') {
      if (!/^\d+$/.test(rawLimit)) return NextResponse.json({ error: 'limit must be an integer between 1 and 200' }, { status: 400 });
      limit = Number(rawLimit);
      if (limit < 1 || limit > 200) return NextResponse.json({ error: 'limit must be an integer between 1 and 200' }, { status: 400 });
    }

    const where: Record<string, unknown> = { status, isDemo };
    if (siteId) where.siteId = siteId;
    if (kind) where.kind = kind;
    const [rows, summary] = await Promise.all([
      prisma.reviewItem.findMany({ where, orderBy: [{ count: 'desc' }, { lastSeen: 'desc' }], take: limit }),
      getReviewSummary(siteId, isDemo),
    ]);
    return NextResponse.json({ items: rows.map(toView), summary });
  } catch (err) {
    logger.error('Review queue list failed', { error: err instanceof Error ? err.message : String(err) });
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const auth = await authorize(req, 'review:decide');
  if (!auth.ok) return denied(auth);
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return NextResponse.json({ error: 'Body must be JSON' }, { status: 400 });
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return NextResponse.json({ error: 'Expected { id, action, ... }' }, { status: 400 });
  }
  const body = raw as Record<string, unknown>;
  if (typeof body.id !== 'string') {
    return NextResponse.json({ error: 'Expected { id, action, ... }' }, { status: 400 });
  }
  if (body.action !== 'approve' && body.action !== 'reject') {
    return NextResponse.json({ error: 'action must be approve or reject' }, { status: 400 });
  }
  const decision: ReviewDecision = {
    action: body.action,
    actorType: typeof body.actorType === 'string' ? body.actorType : undefined,
    actorName: typeof body.actorName === 'string' ? body.actorName : undefined,
    actorFamily: typeof body.actorFamily === 'string' && body.actorFamily ? body.actorFamily : undefined,
    intent: typeof body.intent === 'string' && body.intent ? body.intent : undefined,
    factValue: typeof body.factValue === 'string' ? body.factValue : undefined,
    note: typeof body.note === 'string' ? body.note : undefined,
  };
  try {
    const item = await prisma.reviewItem.findUnique({ where: { id: body.id }, select: { siteId: true, kind: true } });
    if (!item || (auth.principal.siteIds && !auth.principal.siteIds.includes(item.siteId))) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    // Approving a User-Agent, network or TLS fingerprint writes a known fact, which applies to
    // every site, so it needs the same permission as the known-facts API (admin).
    if (decision.action === 'approve' && FACT_ITEM_KINDS.includes(item.kind) && !roleAllows(auth.principal.role, 'facts:write')) {
      return NextResponse.json({ error: 'Forbidden', message: 'Approving this item adds a known fact for every site, which needs the admin role' }, { status: 403 });
    }
    const r = await decideReviewItem(body.id, decision, { reloadFacts: () => knownFactsStore.reloadNow() });
    if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
    await audit(auth.principal, `review.${decision.action}`, body.id, { actorType: decision.actorType, knownFact: r.knownFact?.kind });
    logger.info('Review decision saved', { id: body.id, action: decision.action, actorType: decision.actorType, knownFact: r.knownFact?.kind });
    return NextResponse.json({ success: true, item: r.item, knownFact: r.knownFact });
  } catch (err) {
    logger.error('Review decision failed', { error: err instanceof Error ? err.message : String(err) });
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
