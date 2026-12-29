import { NextRequest, NextResponse } from 'next/server';
import { authorize, audit, denied } from '@/lib/access';
import { checkThreshold, maskUrl, parseRule, ruleFromRow, AlertKind } from '@/lib/alerts';
import { logger } from '@/lib/logger';
import { prisma } from '@/lib/prisma';

export const dynamic = 'force-dynamic';

/**
 * Alert rules (admin role, DEC-044).
 *
 * GET    /api/v1/admin/alerts
 * POST   /api/v1/admin/alerts            { name, kind, threshold, url, siteId?, filter?, windowMin?, minEvents?, cooldownMin?, format?, enabled? }
 * PATCH  /api/v1/admin/alerts?id=...     any of the same fields
 * DELETE /api/v1/admin/alerts?id=...
 *
 * The webhook URL is never returned, only its origin: Slack and similar URLs carry the secret in the path.
 */

const MAX_RULES = 100;

type Row = Parameters<typeof ruleFromRow>[0] & { lastValue: number | null; lastCount: number | null; lastCheckedAt: Date | null; lastError: string | null; createdBy: string; createdAt: Date };

function view(r: Row) {
  const rule = ruleFromRow(r);
  return {
    id: r.id, name: r.name, siteId: r.siteId, kind: r.kind, filter: rule.filter, windowMin: r.windowMin, threshold: r.threshold, minEvents: r.minEvents,
    cooldownMin: r.cooldownMin, destination: maskUrl(r.url), format: r.format, enabled: r.enabled, state: r.state, lastValue: r.lastValue, lastCount: r.lastCount,
    lastCheckedAt: r.lastCheckedAt, lastNotifiedAt: r.lastNotifiedAt, lastError: r.lastError, createdBy: r.createdBy, createdAt: r.createdAt,
  };
}

async function readBody(req: NextRequest): Promise<Record<string, unknown> | undefined> {
  try {
    const b = await req.json();
    return b && typeof b === 'object' && !Array.isArray(b) ? b : undefined;
  } catch {
    return undefined;
  }
}

const auditDetail = (v: Record<string, unknown>) => {
  const { url, ...rest } = v;
  return typeof url === 'string' ? { ...rest, destination: maskUrl(url) } : rest;
};

function handleError(action: string, err: unknown) {
  if ((err as { code?: string })?.code === 'P2025') {
    return NextResponse.json({ error: 'Unknown rule' }, { status: 404 });
  }
  logger.error(`Alert rule ${action} failed`, { error: err instanceof Error ? err.message : String(err) });
  return NextResponse.json({ error: 'Internal Server Error', message: `Failed to ${action} alert rule` }, { status: 500 });
}

export async function GET(req: NextRequest) {
  const auth = await authorize(req, 'alerts:manage');
  if (!auth.ok) return denied(auth);
  try {
    const rows = await prisma.alertRule.findMany({ orderBy: { createdAt: 'desc' }, take: MAX_RULES });
    return NextResponse.json({ rules: rows.map(view) });
  } catch (err) {
    return handleError('list', err);
  }
}

export async function POST(req: NextRequest) {
  const auth = await authorize(req, 'alerts:manage');
  if (!auth.ok) return denied(auth);
  const body = await readBody(req);
  if (!body) return NextResponse.json({ error: 'Body must be a JSON object' }, { status: 400 });
  const p = parseRule(body);
  if (!p.ok) return NextResponse.json({ error: p.error }, { status: 400 });
  const v = p.value;
  const bad = checkThreshold(v.kind as AlertKind, v.threshold!);
  if (bad) return NextResponse.json({ error: bad }, { status: 400 });
  try {
    if (v.siteId && !(await prisma.site.findUnique({ where: { id: v.siteId } }))) return NextResponse.json({ error: 'Unknown siteId' }, { status: 400 });
    if ((await prisma.alertRule.count()) >= MAX_RULES) return NextResponse.json({ error: `At most ${MAX_RULES} rules` }, { status: 400 });
    const row = await prisma.alertRule.create({
      data: {
        name: v.name!, siteId: v.siteId ?? null, kind: v.kind!, filter: JSON.stringify(v.filter ?? {}), windowMin: v.windowMin!, threshold: v.threshold!,
        minEvents: v.minEvents!, cooldownMin: v.cooldownMin!, url: v.url!, format: v.format!, enabled: v.enabled!, createdBy: auth.principal.id,
      },
    });
    await audit(auth.principal, 'alert.create', row.id, auditDetail(v as Record<string, unknown>));
    return NextResponse.json({ success: true, rule: view(row) }, { status: 201 });
  } catch (err) {
    return handleError('create', err);
  }
}

export async function PATCH(req: NextRequest) {
  const auth = await authorize(req, 'alerts:manage');
  if (!auth.ok) return denied(auth);
  const id = new URL(req.url).searchParams.get('id');
  if (!id) return NextResponse.json({ error: 'Missing id parameter' }, { status: 400 });
  const body = await readBody(req);
  if (!body) return NextResponse.json({ error: 'Body must be a JSON object' }, { status: 400 });
  const p = parseRule(body, true);
  if (!p.ok) return NextResponse.json({ error: p.error }, { status: 400 });
  const v = p.value;
  try {
    const row = await prisma.alertRule.findUnique({ where: { id } });
    if (!row) return NextResponse.json({ error: 'Unknown rule' }, { status: 404 });
    const bad = checkThreshold((v.kind ?? row.kind) as AlertKind, v.threshold ?? row.threshold);
    if (bad) return NextResponse.json({ error: bad }, { status: 400 });
    if (v.siteId && !(await prisma.site.findUnique({ where: { id: v.siteId } }))) return NextResponse.json({ error: 'Unknown siteId' }, { status: 400 });
    const { filter, ...rest } = v;
    // A changed condition starts from 'ok' so the next run reports it afresh.
    const conditionChanged = ['siteId', 'kind', 'windowMin', 'threshold', 'minEvents'].some((k) => k in v) || filter !== undefined;
    const updated = await prisma.alertRule.update({
      where: { id },
      data: { ...rest, ...(filter !== undefined ? { filter: JSON.stringify(filter) } : {}), ...(conditionChanged || v.enabled === false ? { state: 'ok' } : {}) },
    });
    await audit(auth.principal, 'alert.update', id, auditDetail(v as Record<string, unknown>));
    return NextResponse.json({ success: true, rule: view(updated) });
  } catch (err) {
    return handleError('update', err);
  }
}

export async function DELETE(req: NextRequest) {
  const auth = await authorize(req, 'alerts:manage');
  if (!auth.ok) return denied(auth);
  const id = new URL(req.url).searchParams.get('id');
  if (!id) return NextResponse.json({ error: 'Missing id parameter' }, { status: 400 });
  try {
    const row = await prisma.alertRule.findUnique({ where: { id } });
    if (!row) return NextResponse.json({ error: 'Unknown rule' }, { status: 404 });
    await prisma.alertRule.delete({ where: { id } });
    await audit(auth.principal, 'alert.delete', id, { name: row.name });
    return NextResponse.json({ success: true });
  } catch (err) {
    return handleError('delete', err);
  }
}
