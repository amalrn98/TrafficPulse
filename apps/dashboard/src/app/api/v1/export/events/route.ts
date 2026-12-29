import { NextRequest, NextResponse } from 'next/server';
import { authorize, audit, denied } from '@/lib/access';
import { CSV_HEADER, csvLine, eventPages, exportRow } from '@/lib/export';
import { dbStore } from '@/lib/db';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

const MAX_DAYS = 31;
const MAX_ROWS = Number(process.env.EXPORT_MAX_ROWS) > 0 ? Number(process.env.EXPORT_MAX_ROWS) : 1_000_000;

/**
 * GET /api/v1/export/events?siteId=...&from=<ISO>&to=<ISO>&format=ndjson|csv
 *
 * One site's events in [from, to), at most 31 days and EXPORT_MAX_ROWS rows (default 1,000,000),
 * oldest first. Analyst role (DEC-042, DEC-043). Columns are listed in docs/EXPORTS.md.
 */
export async function GET(req: NextRequest) {
  const sp = new URL(req.url).searchParams;
  const siteId = sp.get('siteId') || '';
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(siteId)) return NextResponse.json({ error: 'siteId is required' }, { status: 400 });
  const auth = await authorize(req, 'data:export', { siteId });
  if (!auth.ok) return denied(auth);

  const format = sp.get('format') || 'ndjson';
  if (format !== 'ndjson' && format !== 'csv') return NextResponse.json({ error: 'format must be ndjson or csv' }, { status: 400 });
  const to = sp.get('to') ? new Date(sp.get('to')!) : new Date();
  const from = sp.get('from') ? new Date(sp.get('from')!) : new Date(to.getTime() - 24 * 3600_000);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to) return NextResponse.json({ error: 'from and to must be ISO times with from before to' }, { status: 400 });
  if (to.getTime() - from.getTime() > MAX_DAYS * 86_400_000) return NextResponse.json({ error: `At most ${MAX_DAYS} days per request` }, { status: 400 });
  const site = await dbStore.getSiteById(siteId);
  if (!site) return NextResponse.json({ error: 'Unknown site' }, { status: 404 });

  await audit(auth.principal, 'data.export', siteId, { from: from.toISOString(), to: to.toISOString(), format });
  const enc = new TextEncoder();
  const iterator = eventPages(siteId, from, to, 1000, MAX_ROWS);
  let headerSent = format !== 'csv';
  let finished = false;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (finished || req.signal.aborted) {
        finished = true;
        await iterator.return?.(undefined).catch(() => {});
        try {
          controller.close();
        } catch {
          // Already closed.
        }
        return;
      }
      try {
        if (!headerSent) {
          headerSent = true;
          controller.enqueue(enc.encode(CSV_HEADER + '\n'));
          return;
        }
        const { value: page, done } = await iterator.next();
        if (done || req.signal.aborted) {
          finished = true;
          await iterator.return?.(undefined).catch(() => {});
          controller.close();
          return;
        }
        const text = page.map((e) => (format === 'csv' ? csvLine(exportRow(e)) : JSON.stringify(exportRow(e)))).join('\n') + '\n';
        controller.enqueue(enc.encode(text));
      } catch (err) {
        finished = true;
        logger.error('Event export failed', { siteId, error: err instanceof Error ? err.message : String(err) });
        controller.error(err);
      }
    },
    async cancel() {
      finished = true;
      await iterator.return?.(undefined).catch(() => {});
    },
  });
  const name = `trafficpulse-${siteId}-${from.toISOString().slice(0, 10)}.${format === 'csv' ? 'csv' : 'ndjson'}`;
  return new NextResponse(stream, {
    status: 200,
    headers: {
      'Content-Type': format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8',
      'Content-Disposition': `attachment; filename="${name}"`,
      'Cache-Control': 'no-store',
    },
  });
}
