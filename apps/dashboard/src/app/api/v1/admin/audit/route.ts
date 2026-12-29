import { NextRequest, NextResponse } from 'next/server';
import { authorize, denied } from '@/lib/access';
import { logger } from '@/lib/logger';
import { prisma } from '@/lib/prisma';

export const dynamic = 'force-dynamic';

/** GET /api/v1/admin/audit?action=&actor=&limit=100&before=<ISO time>  (admin role, DEC-042) */
export async function GET(req: NextRequest) {
  const auth = await authorize(req, 'audit:read');
  if (!auth.ok) return denied(auth);
  const sp = new URL(req.url).searchParams;
  const rawLimit = sp.get('limit');
  let limit = 100;
  if (rawLimit !== null && rawLimit !== '') {
    if (!/^\d+$/.test(rawLimit)) return NextResponse.json({ error: 'limit must be an integer between 1 and 500' }, { status: 400 });
    limit = Number(rawLimit);
    if (limit < 1 || limit > 500) return NextResponse.json({ error: 'limit must be an integer between 1 and 500' }, { status: 400 });
  }
  const where: Record<string, unknown> = {};
  const action = sp.get('action');
  if (action) where.action = action.slice(0, 80);
  const actor = sp.get('actor');
  if (actor) where.actor = actor.slice(0, 200);
  const before = sp.get('before');
  if (before) {
    const d = new Date(before);
    if (Number.isNaN(d.getTime())) return NextResponse.json({ error: 'before must be an ISO time' }, { status: 400 });
    where.at = { lt: d };
  }
  try {
    const rows = await prisma.auditLog.findMany({ where, orderBy: { at: 'desc' }, take: limit });
    return NextResponse.json({
      entries: rows.map((r) => ({ ...r, detail: r.detail ? safe(r.detail) : null })),
    });
  } catch (err) {
    logger.error('Audit log list failed', { error: err instanceof Error ? err.message : String(err) });
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}

function safe(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
