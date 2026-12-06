import { NextRequest, NextResponse } from 'next/server';
import { verifyAdminAuth } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { knownFactsStore } from '@/lib/known-facts-store';
import { logger } from '@/lib/logger';
import { decideReviewItem, getReviewSummary, toView, ReviewDecision } from '@/lib/review';
import { REVIEW_KINDS } from '@/lib/review-types';

/**
 * Review queue.
 *
 * GET  /api/v1/admin/review?siteId=...&status=pending&kind=user_agent&limit=50
 * POST /api/v1/admin/review  { id, action: 'approve' | 'reject', actorType, actorName, actorFamily?, intent?, factValue?, note? }
 *
 * Approving a User-Agent or network adds a known fact (source "review_queue").
 * All methods need ADMIN_API_KEY.
 */

const STATUSES = ['collecting', 'pending', 'approved', 'rejected'];

function unauthorized(error?: string) {
  return NextResponse.json({ error: 'Unauthorized', message: error || 'Authentication required' }, { status: 401 });
}

export async function GET(req: NextRequest) {
  const auth = verifyAdminAuth(req);
  if (!auth.authorized) return unauthorized(auth.error);
  try {
    const { searchParams } = new URL(req.url);
    const siteId = searchParams.get('siteId') || undefined;
    const status = searchParams.get('status') || 'pending';
    const kind = searchParams.get('kind');
    const isDemo = searchParams.get('demo') === 'true';
    if (!STATUSES.includes(status)) return NextResponse.json({ error: 'Invalid status', statuses: STATUSES }, { status: 400 });
    if (kind && !(REVIEW_KINDS as readonly string[]).includes(kind)) return NextResponse.json({ error: 'Invalid kind', kinds: REVIEW_KINDS }, { status: 400 });
    const limit = Math.min(200, Math.max(1, Number(searchParams.get('limit') || 50) || 50));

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
  const auth = verifyAdminAuth(req);
  if (!auth.authorized) return unauthorized(auth.error);
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Body must be JSON' }, { status: 400 });
  }
  if (!body || typeof body !== 'object' || typeof body.id !== 'string') {
    return NextResponse.json({ error: 'Expected { id, action, ... }' }, { status: 400 });
  }
  const decision: ReviewDecision = {
    action: body.action === 'approve' || body.action === 'reject' ? body.action : ('invalid' as 'approve'),
    actorType: typeof body.actorType === 'string' ? body.actorType : undefined,
    actorName: typeof body.actorName === 'string' ? body.actorName : undefined,
    actorFamily: typeof body.actorFamily === 'string' && body.actorFamily ? body.actorFamily : undefined,
    intent: typeof body.intent === 'string' && body.intent ? body.intent : undefined,
    factValue: typeof body.factValue === 'string' ? body.factValue : undefined,
    note: typeof body.note === 'string' ? body.note : undefined,
  };
  if (body.action !== 'approve' && body.action !== 'reject') return NextResponse.json({ error: 'action must be approve or reject' }, { status: 400 });
  try {
    const r = await decideReviewItem(body.id, decision, { reloadFacts: () => knownFactsStore.reloadNow() });
    if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
    logger.info('Review decision saved', { id: body.id, action: decision.action, actorType: decision.actorType, knownFact: r.knownFact?.kind });
    return NextResponse.json({ success: true, item: r.item, knownFact: r.knownFact });
  } catch (err) {
    logger.error('Review decision failed', { error: err instanceof Error ? err.message : String(err) });
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
