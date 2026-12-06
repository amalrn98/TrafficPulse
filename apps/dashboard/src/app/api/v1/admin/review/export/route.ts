import { NextRequest, NextResponse } from 'next/server';
import { authorize, audit, denied } from '@/lib/access';
import { prisma } from '@/lib/prisma';
import { logger } from '@/lib/logger';
import { toLabeledExample, toView } from '@/lib/review';

/**
 * Labeled examples from the review queue, one JSON object per line (NDJSON), for
 * training and testing the decision model.
 *
 * GET /api/v1/admin/review/export?siteId=...   (analyst role, DEC-042)
 */
export async function GET(req: NextRequest) {
  const siteId = new URL(req.url).searchParams.get('siteId') || undefined;
  const auth = await authorize(req, 'review:export', { siteId: siteId ?? null });
  if (!auth.ok) return denied(auth);
  if (!siteId && auth.principal.siteIds) return NextResponse.json({ error: 'siteId is required for a site-scoped token' }, { status: 400 });
  try {
    const where: Record<string, unknown> = { status: 'approved', isDemo: false };
    if (siteId) where.siteId = siteId;
    const rows = await prisma.reviewItem.findMany({ where, orderBy: { reviewedAt: 'asc' }, take: 10_000 });
    await audit(auth.principal, 'review.export', siteId ?? null, { rows: rows.length });
    const body = rows.map((r) => JSON.stringify(toLabeledExample(toView(r)))).join('\n') + (rows.length ? '\n' : '');
    return new NextResponse(body, {
      status: 200,
      headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Content-Disposition': 'attachment; filename="review-labels.ndjson"' },
    });
  } catch (err) {
    logger.error('Review export failed', { error: err instanceof Error ? err.message : String(err) });
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
