import { NextRequest, NextResponse } from 'next/server';
import { verifyAdminAuth } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { logger } from '@/lib/logger';
import { toLabeledExample, toView } from '@/lib/review';

/**
 * Labeled examples from the review queue, one JSON object per line (NDJSON), for
 * training and testing the decision model.
 *
 * GET /api/v1/admin/review/export?siteId=...   (needs ADMIN_API_KEY)
 */
export async function GET(req: NextRequest) {
  const auth = verifyAdminAuth(req);
  if (!auth.authorized) return NextResponse.json({ error: 'Unauthorized', message: auth.error || 'Authentication required' }, { status: 401 });
  try {
    const siteId = new URL(req.url).searchParams.get('siteId') || undefined;
    const where: Record<string, unknown> = { status: 'approved', isDemo: false };
    if (siteId) where.siteId = siteId;
    const rows = await prisma.reviewItem.findMany({ where, orderBy: { reviewedAt: 'asc' }, take: 10_000 });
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
