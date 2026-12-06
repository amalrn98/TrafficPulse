import { NextRequest, NextResponse } from 'next/server';
import { dbStore } from '@/lib/db';
import { verifyAdminAuth } from '@/lib/auth';
import { createLiveStream } from '@/lib/live';

export const dynamic = 'force-dynamic';

/** Open streams per process. Each one runs a cheap query every few seconds. */
const MAX_STREAMS = Number(process.env.LIVE_MAX_STREAMS || 50);
const g = globalThis as unknown as { __tpLiveStreams?: number };

/**
 * GET /api/v1/analytics/stream?siteId=...
 *
 * Server-Sent Events that tell an admin dashboard when a site has new data. It needs the
 * admin key in a header, so the dashboard reads it with fetch() rather than EventSource
 * (which cannot send headers). Notices carry no event data.
 */
export async function GET(req: NextRequest) {
  const auth = verifyAdminAuth(req);
  if (!auth.authorized) {
    return NextResponse.json({ error: 'Unauthorized', message: auth.error || 'Authentication required' }, { status: 401 });
  }
  if (process.env.LIVE_UPDATES === 'false') {
    return NextResponse.json({ error: 'Not Found', message: 'Live updates are turned off' }, { status: 404 });
  }
  const siteId = req.nextUrl.searchParams.get('siteId') || '';
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(siteId)) {
    return NextResponse.json({ error: 'Bad Request', message: 'siteId is required' }, { status: 400 });
  }
  const site = await dbStore.getSiteById(siteId);
  if (!site) return NextResponse.json({ error: 'Not Found', message: 'Unknown site' }, { status: 404 });

  const open = g.__tpLiveStreams ?? 0;
  if (open >= MAX_STREAMS) {
    return NextResponse.json({ error: 'Too Many Requests', message: 'Too many live streams; the dashboard falls back to polling' }, { status: 429, headers: { 'Retry-After': '30' } });
  }
  g.__tpLiveStreams = open + 1;

  const stream = createLiveStream({
    siteId,
    latest: () => dbStore.getLatestEventTime(siteId, site.isDemo),
    signal: req.signal,
    onClose: () => {
      g.__tpLiveStreams = Math.max(0, (g.__tpLiveStreams ?? 1) - 1);
    },
  });
  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
