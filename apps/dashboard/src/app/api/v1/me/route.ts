import { NextRequest, NextResponse } from 'next/server';
import { identify } from '@/lib/access';

export const dynamic = 'force-dynamic';

/** GET /api/v1/me: who the caller is, its role and sites (DEC-042). */
export async function GET(req: NextRequest) {
  const p = await identify(req);
  if ('error' in p) return NextResponse.json({ error: 'Unauthorized', message: p.error }, { status: 401 });
  return NextResponse.json({ kind: p.kind, id: p.id, role: p.role, siteIds: p.siteIds });
}
