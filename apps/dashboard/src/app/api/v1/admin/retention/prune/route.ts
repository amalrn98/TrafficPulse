import { NextRequest, NextResponse } from 'next/server';
import { authorize, audit, denied } from '@/lib/access';
import { dbStore } from '@/lib/db';
import { logger } from '@/lib/logger';

/**
 * POST /api/v1/admin/retention/prune
 * Triggers retention pruning of events older than RETENTION_DAYS (default 90).
 * Admin role (DEC-042), as documented in docs/SELF_HOSTING.md.
 */
export async function POST(req: NextRequest) {
  const auth = await authorize(req, 'retention:run');
  if (!auth.ok) return denied(auth);

  try {
    let retentionDays = parseInt(process.env.RETENTION_DAYS || '90', 10);
    if (Number.isNaN(retentionDays) || retentionDays <= 0) {
      retentionDays = 90;
    }

    const { searchParams } = new URL(req.url);
    const queryDays = searchParams.get('retentionDays');
    if (queryDays !== null && queryDays !== '') {
      if (!/^\d+$/.test(queryDays)) {
        return NextResponse.json({ error: 'retentionDays must be a positive integer' }, { status: 400 });
      }
      const parsed = Number(queryDays);
      if (parsed < 1 || parsed > 36500) {
        return NextResponse.json({ error: 'retentionDays must be between 1 and 36500' }, { status: 400 });
      }
      retentionDays = parsed;
    } else {
      let rawText = '';
      try {
        rawText = await req.text();
      } catch {
        rawText = '';
      }
      if (rawText.trim()) {
        let body: unknown;
        try {
          body = JSON.parse(rawText);
        } catch {
          return NextResponse.json({ error: 'Body must be valid JSON' }, { status: 400 });
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return NextResponse.json({ error: 'Body must be a JSON object' }, { status: 400 });
        }
        const d = (body as Record<string, unknown>).retentionDays;
        if (d !== undefined) {
          if (typeof d !== 'number' || !Number.isInteger(d) || d < 1 || d > 36500) {
            return NextResponse.json({ error: 'retentionDays must be an integer between 1 and 36500' }, { status: 400 });
          }
          retentionDays = d;
        }
      }
    }

    const res = await dbStore.pruneRetentionEvents(retentionDays);
    await audit(auth.principal, 'retention.prune', null, { retentionDays, deletedEvents: res.count });
    logger.info('Retention pruning completed', {
      retentionDays,
      deletedEvents: res.count,
    });

    return NextResponse.json({
      success: true,
      retentionDays,
      deletedEvents: res.count,
      timestamp: new Date().toISOString(),
    });
  } catch (err: unknown) {
    logger.error('Retention pruning failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return NextResponse.json(
      { error: 'Internal Server Error', message: 'Failed to prune retention events' },
      { status: 500 }
    );
  }
}
