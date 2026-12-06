import { NextRequest, NextResponse } from 'next/server';
import { authorize, denied } from '@/lib/access';
import { prisma } from '@/lib/prisma';

export const dynamic = 'force-dynamic';

/** GET /api/v1/admin/audit?action=&actor=&limit=100&before=<ISO time>  (admin role, DEC-042) */
export async function GET(req: NextRequest) {
  const auth = await authorize(req, 'audit:read');
  if (!auth.ok) return denied(auth);
  const sp = new URL(req.url).searchParams;
  const limit = Math.min(500, Math.max(1, Number(sp.get('limit') || 100) || 100));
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
  const rows = await prisma.auditLog.findMany({ where, orderBy: { at: 'desc' }, take: limit });
  return NextResponse.json({
    entries: rows.map((r) => ({ ...r, detail: r.detail ? safe(r.detail) : null })),
  });
}

function safe(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
