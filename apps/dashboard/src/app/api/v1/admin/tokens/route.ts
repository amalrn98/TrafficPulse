import { NextRequest, NextResponse } from 'next/server';
import { authorize, audit, denied, hashToken, newToken, ROLES, Role } from '@/lib/access';
import { logger } from '@/lib/logger';
import { prisma } from '@/lib/prisma';

export const dynamic = 'force-dynamic';

/**
 * Dashboard API tokens (admin role, DEC-042).
 *
 * GET    /api/v1/admin/tokens
 * POST   /api/v1/admin/tokens   { name, role: viewer|analyst|admin, siteIds?: string[], expiresInDays?: number }
 *        The token is in the response once and never again. Only its SHA-256 hash is stored.
 * DELETE /api/v1/admin/tokens?id=...   (revokes)
 */

const MAX_DAYS = 3650;

function view(t: { id: string; name: string; role: string; siteIds: string | null; prefix: string; createdBy: string; createdAt: Date; expiresAt: Date | null; revokedAt: Date | null; lastUsedAt: Date | null }) {
  let siteIds: string[] | null = null;
  try {
    siteIds = t.siteIds ? JSON.parse(t.siteIds) : null;
  } catch {
    siteIds = [];
  }
  return { id: t.id, name: t.name, role: t.role, siteIds, prefix: t.prefix, createdBy: t.createdBy, createdAt: t.createdAt, expiresAt: t.expiresAt, revokedAt: t.revokedAt, lastUsedAt: t.lastUsedAt };
}

export async function GET(req: NextRequest) {
  const auth = await authorize(req, 'tokens:manage');
  if (!auth.ok) return denied(auth);
  try {
    const rows = await prisma.apiToken.findMany({ orderBy: { createdAt: 'desc' }, take: 500 });
    return NextResponse.json({ tokens: rows.map(view) });
  } catch (err) {
    logger.error('Token list failed', { error: err instanceof Error ? err.message : String(err) });
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const auth = await authorize(req, 'tokens:manage');
  if (!auth.ok) return denied(auth);
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return NextResponse.json({ error: 'Body must be JSON' }, { status: 400 });
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return NextResponse.json({ error: 'Body must be a JSON object' }, { status: 400 });
  }
  const body = raw as Record<string, unknown>;
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 120) : '';
  if (!name) return NextResponse.json({ error: 'name is required' }, { status: 400 });
  if (typeof body.role !== 'string' || !(ROLES as string[]).includes(body.role)) return NextResponse.json({ error: 'role must be viewer, analyst or admin' }, { status: 400 });
  const role = body.role as Role;

  try {
    let siteIds: string[] | null = null;
    if (body.siteIds !== undefined && body.siteIds !== null) {
      if (!Array.isArray(body.siteIds) || body.siteIds.length === 0 || body.siteIds.length > 100 || !body.siteIds.every((x) => typeof x === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(x))) {
        return NextResponse.json({ error: 'siteIds must be a non-empty list of site ids' }, { status: 400 });
      }
      siteIds = [...new Set(body.siteIds as string[])];
      const found = await prisma.site.count({ where: { id: { in: siteIds } } });
      if (found !== siteIds.length) return NextResponse.json({ error: 'Unknown site id in siteIds' }, { status: 400 });
      // An admin token manages tokens and deletes data across sites, so it cannot be site-scoped.
      if (role === 'admin') return NextResponse.json({ error: 'An admin token cannot be limited to sites' }, { status: 400 });
    }
    let expiresAt: Date | null = null;
    if (body.expiresInDays !== undefined && body.expiresInDays !== null) {
      const d = body.expiresInDays;
      if (typeof d !== 'number' || !Number.isInteger(d) || d < 1 || d > MAX_DAYS) {
        return NextResponse.json({ error: `expiresInDays must be an integer between 1 and ${MAX_DAYS}` }, { status: 400 });
      }
      expiresAt = new Date(Date.now() + d * 86_400_000);
    }

    const token = newToken();
    const row = await prisma.apiToken.create({
      data: { name, role, siteIds: siteIds ? JSON.stringify(siteIds) : null, tokenHash: hashToken(token), prefix: token.slice(0, 12), createdBy: auth.principal.id, expiresAt },
    });
    await audit(auth.principal, 'token.create', row.id, { name, role, siteIds, expiresAt });
    return NextResponse.json(
      { success: true, token, info: view(row) },
      { status: 201, headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    logger.error('Token creation failed', { error: err instanceof Error ? err.message : String(err) });
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  const auth = await authorize(req, 'tokens:manage');
  if (!auth.ok) return denied(auth);
  const id = new URL(req.url).searchParams.get('id');
  if (!id) return NextResponse.json({ error: 'Missing id parameter' }, { status: 400 });
  try {
    const row = await prisma.apiToken.findUnique({ where: { id } });
    if (!row) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    if (!row.revokedAt) await prisma.apiToken.update({ where: { id }, data: { revokedAt: new Date() } });
    await audit(auth.principal, 'token.revoke', id, { name: row.name });
    return NextResponse.json({ success: true });
  } catch (err) {
    if ((err as { code?: string })?.code === 'P2025') return NextResponse.json({ error: 'Not found' }, { status: 404 });
    logger.error('Token revocation failed', { error: err instanceof Error ? err.message : String(err) });
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
