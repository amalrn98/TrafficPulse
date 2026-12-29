import { NextRequest, NextResponse } from 'next/server';
import { authorize, audit, denied } from '@/lib/access';
import { checkWebhookUrl, deliver, evaluateRule, messageFor, ruleFromRow } from '@/lib/alerts';
import { logger } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { MemoryRateLimiter } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';

const testAlertLimiter = new MemoryRateLimiter({ maxTokens: 5, refillRatePerSec: 0.2 });

/** POST /api/v1/admin/alerts/test?id=...  Sends a test message with the rule's current value (admin role, DEC-044). */
export async function POST(req: NextRequest) {
  const auth = await authorize(req, 'alerts:manage');
  if (!auth.ok) return denied(auth);
  const limit = testAlertLimiter.check(auth.principal.id);
  if (!limit.allowed) {
    return NextResponse.json(
      { error: 'Too Many Requests', retryAfterSec: limit.retryAfterSec },
      { status: 429, headers: { 'Retry-After': String(limit.retryAfterSec || 1) } }
    );
  }
  const id = new URL(req.url).searchParams.get('id');
  if (!id) return NextResponse.json({ error: 'Missing id parameter' }, { status: 400 });
  try {
    const row = await prisma.alertRule.findUnique({ where: { id } });
    if (!row) return NextResponse.json({ error: 'Unknown rule' }, { status: 404 });
    const rule = ruleFromRow(row);
    // Settings may have changed since the rule was saved (for example ALERT_ALLOW_PRIVATE).
    const bad = checkWebhookUrl(rule.url);
    if (bad) return NextResponse.json({ error: bad }, { status: 400 });
    const e = await evaluateRule(rule);
    await audit(auth.principal, 'alert.test', id);
    try {
      await deliver(rule.url, rule.format, await messageFor(rule, 'test', e));
    } catch (err) {
      return NextResponse.json(
        { success: false, error: err instanceof Error ? err.message : String(err), evaluation: { ...e, value: Number.isFinite(e.value) ? e.value : null } },
        { status: 502 }
      );
    }
    return NextResponse.json({ success: true, evaluation: { ...e, value: Number.isFinite(e.value) ? e.value : null } });
  } catch (err) {
    logger.error('Alert test failed', { error: err instanceof Error ? err.message : String(err) });
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
