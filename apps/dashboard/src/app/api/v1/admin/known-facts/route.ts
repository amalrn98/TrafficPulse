import { NextRequest, NextResponse } from 'next/server';
import { KNOWN_FACT_KINDS, parseKnownFact } from '@trafficpulse/classifier';
import { authorize, audit, denied } from '@/lib/access';
import { prisma } from '@/lib/prisma';
import { knownFactsStore } from '@/lib/known-facts-store';
import { logger } from '@/lib/logger';

/**
 * Known facts the classifier checks first (Layer 1). Changes apply on this instance at
 * once and on other instances within KNOWN_FACTS_REFRESH_SEC (default 60 s).
 *
 * GET    /api/v1/admin/known-facts?kind=referrer&enabled=true
 * POST   /api/v1/admin/known-facts   { kind, value, data, source? }   (creates or updates)
 * PATCH  /api/v1/admin/known-facts   { id, enabled }
 * DELETE /api/v1/admin/known-facts?id=...
 *
 * Reading needs the analyst role, changes the admin role (DEC-042).
 */

function serverError(action: string, err: unknown) {
  logger.error(`Known facts ${action} failed`, { error: err instanceof Error ? err.message : String(err) });
  return NextResponse.json({ error: 'Internal Server Error', message: `Failed to ${action} known facts` }, { status: 500 });
}

export async function GET(req: NextRequest) {
  const auth = await authorize(req, 'facts:read');
  if (!auth.ok) return denied(auth);
  try {
    const { searchParams } = new URL(req.url);
    const where: Record<string, unknown> = {};
    const kind = searchParams.get('kind');
    if (kind) {
      if (!(KNOWN_FACT_KINDS as readonly string[]).includes(kind)) {
        return NextResponse.json({ error: 'Invalid kind', kinds: KNOWN_FACT_KINDS }, { status: 400 });
      }
      where.kind = kind;
    }
    const enabled = searchParams.get('enabled');
    if (enabled === 'true' || enabled === 'false') where.enabled = enabled === 'true';

    const rows = await prisma.knownFact.findMany({ where, orderBy: { updatedAt: 'desc' }, take: 1000 });
    return NextResponse.json({
      facts: rows.map((r) => ({ ...r, data: safeParse(r.data) })),
      store: knownFactsStore.stats(),
      kinds: KNOWN_FACT_KINDS,
    });
  } catch (err) {
    return serverError('list', err);
  }
}

export async function POST(req: NextRequest) {
  const auth = await authorize(req, 'facts:write');
  if (!auth.ok) return denied(auth);

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Body must be JSON' }, { status: 400 });
  }
  if (!body || typeof body !== 'object') return NextResponse.json({ error: 'Body must be a JSON object' }, { status: 400 });

  const parsed = parseKnownFact({
    kind: String(body.kind ?? ''),
    value: String(body.value ?? ''),
    data: body.data ?? {},
    source: typeof body.source === 'string' ? body.source : 'admin_api',
  });
  if (!parsed.ok) return NextResponse.json({ error: 'Invalid fact', message: parsed.error }, { status: 400 });

  try {
    const kind = String(body.kind);
    const data = JSON.stringify(body.data ?? {});
    const source = typeof body.source === 'string' ? body.source.slice(0, 40) : 'admin_api';
    const fact = await prisma.knownFact.upsert({
      where: { kind_value: { kind, value: parsed.key } },
      create: { kind, value: parsed.key, data, source, enabled: true },
      update: { data, source, enabled: true },
    });
    await knownFactsStore.reloadNow();
    await audit(auth.principal, 'known_fact.save', fact.id, { kind, value: parsed.key, source });
    logger.info('Known fact saved', { kind, value: parsed.key, source });
    return NextResponse.json({ success: true, fact: { ...fact, data: safeParse(fact.data) } }, { status: 201 });
  } catch (err) {
    return serverError('save', err);
  }
}

export async function PATCH(req: NextRequest) {
  const auth = await authorize(req, 'facts:write');
  if (!auth.ok) return denied(auth);
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Body must be JSON' }, { status: 400 });
  }
  if (typeof body?.id !== 'string' || typeof body.enabled !== 'boolean') {
    return NextResponse.json({ error: 'Expected { id: string, enabled: boolean }' }, { status: 400 });
  }
  try {
    const fact = await prisma.knownFact.update({ where: { id: body.id }, data: { enabled: body.enabled } });
    await knownFactsStore.reloadNow();
    await audit(auth.principal, body.enabled ? 'known_fact.enable' : 'known_fact.disable', fact.id, { kind: fact.kind, value: fact.value });
    return NextResponse.json({ success: true, fact: { ...fact, data: safeParse(fact.data) } });
  } catch (err) {
    if ((err as { code?: string })?.code === 'P2025') return NextResponse.json({ error: 'Not found' }, { status: 404 });
    return serverError('update', err);
  }
}

export async function DELETE(req: NextRequest) {
  const auth = await authorize(req, 'facts:write');
  if (!auth.ok) return denied(auth);
  const id = new URL(req.url).searchParams.get('id');
  if (!id) return NextResponse.json({ error: 'Missing id parameter' }, { status: 400 });
  try {
    const fact = await prisma.knownFact.delete({ where: { id } });
    await knownFactsStore.reloadNow();
    await audit(auth.principal, 'known_fact.delete', id, { kind: fact.kind, value: fact.value });
    return NextResponse.json({ success: true });
  } catch (err) {
    if ((err as { code?: string })?.code === 'P2025') return NextResponse.json({ error: 'Not found' }, { status: 404 });
    return serverError('delete', err);
  }
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
