import { NextRequest, NextResponse } from 'next/server';
import { KNOWN_FACT_KINDS, parseKnownFact, type KnownFactsInput } from '@trafficpulse/classifier';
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
    const rawLimit = searchParams.get('limit');
    let limit = 500;
    if (rawLimit !== null && rawLimit !== '') {
      if (!/^\d+$/.test(rawLimit)) return NextResponse.json({ error: 'limit must be an integer between 1 and 1000' }, { status: 400 });
      limit = Number(rawLimit);
      if (limit < 1 || limit > 1000) return NextResponse.json({ error: 'limit must be an integer between 1 and 1000' }, { status: 400 });
    }

    const rows = await prisma.knownFact.findMany({ where, orderBy: { updatedAt: 'desc' }, take: limit });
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
  const rawData = body.data && typeof body.data === 'object' && !Array.isArray(body.data) ? (body.data as Record<string, unknown>) : {};
  const source = typeof body.source === 'string' ? body.source.slice(0, 40) : 'admin_api';

  const parsed = parseKnownFact({
    kind: String(body.kind ?? ''),
    value: String(body.value ?? ''),
    data: rawData,
    source,
  });
  if (!parsed.ok) return NextResponse.json({ error: 'Invalid fact', message: parsed.error }, { status: 400 });

  // Persist only the sanitised fields accepted by parseKnownFact.
  const sanitisedData = extractSanitisedData(parsed.input, String(body.kind));

  try {
    const kind = String(body.kind);
    const data = JSON.stringify(sanitisedData);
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
  if (typeof body.id !== 'string' || typeof body.enabled !== 'boolean') {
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

function extractSanitisedData(input: KnownFactsInput, kind: string): Record<string, unknown> {
  switch (kind) {
    case 'referrer': {
      const r = input.referrers?.[0];
      return r ? { source: r.source, type: r.type } : {};
    }
    case 'utm_source': {
      const u = input.utmSources?.[0];
      return u ? { source: u.source, type: u.type } : {};
    }
    case 'hosting_asn': {
      const h = input.hostingAsns?.[0];
      return h ? { kind: h.kind, org: h.org } : {};
    }
    case 'rdns': {
      const r = input.rdns?.[0];
      return r ? { actorFamily: r.actorFamily, suffixes: r.suffixes, ...(r.sourceUrl ? { sourceUrl: r.sourceUrl } : {}) } : {};
    }
    case 'vendor_cidr': {
      const cidrs = input.vendorCidrs;
      if (cidrs && typeof cidrs === 'object') {
        const family = Object.keys(cidrs)[0];
        if (family) return { actorFamily: family };
      }
      return {};
    }
    case 'in_app': {
      const a = input.inApps?.[0];
      return a ? { match: a.match, app: a.app } : {};
    }
    case 'signature_agent': {
      const s = input.signatureAgents?.[0];
      return s
        ? { actorType: s.actorType, actorName: s.actorName, actorFamily: s.actorFamily, ...(s.intent ? { intent: s.intent } : {}) }
        : {};
    }
    default: {
      const id = input.identifiers?.[0];
      return id
        ? {
            actorType: id.actorType,
            actorName: id.actorName,
            ...(id.actorFamily ? { actorFamily: id.actorFamily } : {}),
            ...(id.intent ? { intent: id.intent } : {}),
          }
        : {};
    }
  }
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
