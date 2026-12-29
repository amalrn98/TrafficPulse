import { createHmac } from 'crypto';
import { lookup as dnsLookup } from 'dns/promises';
import http from 'http';
import https from 'https';
import { isIP } from 'net';
import { prisma } from './prisma';
import { logger } from './logger';

/**
 * Alerts (DEC-044). Administrators define rules. With ALERT_WORKER=true, one process
 * checks enabled rules every ALERT_INTERVAL_SEC seconds and posts webhook messages
 * when a rule starts firing and when it stops.
 *
 * Messages carry counts and rule metadata only. They never carry visitor data.
 */

export const ALERT_KINDS = ['count', 'share', 'spike'] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];
export const FILTER_FIELDS = ['actorType', 'trafficCategory', 'verificationStatus', 'signatureStatus', 'vendorId', 'agentMode', 'networkType'] as const;
export type AlertFilter = Partial<Record<(typeof FILTER_FIELDS)[number], string>>;
export const BASELINE_WINDOWS = 24;

export interface AlertRuleInput {
  name: string;
  siteId: string | null;
  kind: AlertKind;
  filter: AlertFilter;
  windowMin: number;
  threshold: number;
  minEvents: number;
  cooldownMin: number;
  url: string;
  format: 'json' | 'slack';
  enabled: boolean;
}

type Rule = AlertRuleInput & { id: string; state: string; lastNotifiedAt: Date | null };

const PRIVATE_V4 = [
  /^0\./,
  /^10\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
  /^127\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.0\.0\./,
  /^192\.168\./,
  /^198\.(18|19)\./,
  /^22[4-9]\./,
  /^23\d\./,
  /^24\d\./,
  /^25[0-5]\./,
];

function isPrivateIp(address: string): boolean {
  const clean = address.trim().toLowerCase();
  const mapped = clean.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped) return PRIVATE_V4.some((r) => r.test(mapped[1]));
  const ip = isIP(clean);
  if (ip === 4) return PRIVATE_V4.some((r) => r.test(clean));
  if (ip === 6) {
    return (
      clean.startsWith('::') ||
      /^f[cd]/.test(clean) ||
      /^fe[89ab]/.test(clean) ||
      /^fec0:/.test(clean) ||
      /^ff/.test(clean) ||
      clean.startsWith('64:ff9b:')
    );
  }
  return true;
}

/** Check a webhook URL. Return an error message, or undefined when acceptable. */
export function checkWebhookUrl(raw: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return 'url is not a valid URL';
  }
  if (u.username || u.password) return 'url must not contain credentials';
  const httpOk = env.NODE_ENV !== 'production' || env.ALERT_ALLOW_HTTP === 'true';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && httpOk)) return 'url must use https';
  if (env.ALERT_ALLOW_PRIVATE === 'true') return undefined;
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) {
    return 'url must not point at a local or internal host (ALERT_ALLOW_PRIVATE=true allows it)';
  }
  if (isIP(host) !== 0 && isPrivateIp(host)) {
    return 'url must not point at a private address (ALERT_ALLOW_PRIVATE=true allows it)';
  }
  return undefined;
}

/** Validate a create or update body. Setting partial to true allows missing fields for PATCH. */
export function parseRule(body: Record<string, unknown>, partial = false): { ok: true; value: Partial<AlertRuleInput> } | { ok: false; error: string } {
  const v: Partial<AlertRuleInput> = {};
  const has = (k: string) => body[k] !== undefined;
  const need = (k: string) => !partial || has(k);
  if (need('name')) {
    if (typeof body.name !== 'string' || !body.name.trim()) return { ok: false, error: 'name is required' };
    v.name = body.name.trim().slice(0, 120);
  }
  if (has('siteId')) {
    if (body.siteId !== null && (typeof body.siteId !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(body.siteId))) {
      return { ok: false, error: 'siteId must be a site id or null' };
    }
    v.siteId = body.siteId as string | null;
  } else if (!partial) {
    v.siteId = null;
  }
  if (need('kind')) {
    if (!(ALERT_KINDS as readonly unknown[]).includes(body.kind)) return { ok: false, error: 'kind must be count, share, or spike' };
    v.kind = body.kind as AlertKind;
  }
  if (has('filter') || !partial) {
    const f = body.filter ?? {};
    if (!f || typeof f !== 'object' || Array.isArray(f)) return { ok: false, error: 'filter must be an object' };
    const out: AlertFilter = {};
    for (const [k, val] of Object.entries(f as Record<string, unknown>)) {
      if (!(FILTER_FIELDS as readonly string[]).includes(k)) {
        return { ok: false, error: `filter field ${k} is not supported (${FILTER_FIELDS.join(', ')})` };
      }
      if (typeof val !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(val)) {
        return { ok: false, error: `filter.${k} must be a short string` };
      }
      out[k as keyof AlertFilter] = val;
    }
    v.filter = out;
  }
  const num = (k: keyof AlertRuleInput, min: number, max: number, def?: number) => {
    if (!has(k)) {
      if (!partial && def !== undefined) (v as Record<string, unknown>)[k] = def;
      return undefined;
    }
    const raw = body[k];
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < min || raw > max) {
      return `${k} must be a number between ${min} and ${max}`;
    }
    (v as Record<string, unknown>)[k] = raw;
    return undefined;
  };
  const err = num('windowMin', 5, 1440, 60) ?? num('minEvents', 1, 1e9, 20) ?? num('cooldownMin', 0, 10080, 60) ?? num('threshold', 0, 1e9);
  if (err) return { ok: false, error: err };
  if (!partial && v.threshold === undefined) return { ok: false, error: 'threshold is required' };
  if (v.windowMin !== undefined) v.windowMin = Math.round(v.windowMin);
  if (v.minEvents !== undefined) v.minEvents = Math.round(v.minEvents);
  if (v.cooldownMin !== undefined) v.cooldownMin = Math.round(v.cooldownMin);
  if (need('url')) {
    if (typeof body.url !== 'string') return { ok: false, error: 'url is required' };
    const bad = checkWebhookUrl(body.url);
    if (bad) return { ok: false, error: bad };
    v.url = body.url;
  }
  if (has('format') || !partial) {
    const f = body.format ?? 'json';
    if (f !== 'json' && f !== 'slack') return { ok: false, error: 'format must be json or slack' };
    v.format = f;
  }
  if (has('enabled') || !partial) {
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') return { ok: false, error: 'enabled must be true or false' };
    v.enabled = (body.enabled as boolean | undefined) ?? true;
  }
  return { ok: true, value: v };
}

/** Validate threshold rules that depend on the alert kind. */
export function checkThreshold(kind: AlertKind, threshold: number): string | undefined {
  if (kind === 'share' && (threshold <= 0 || threshold > 1)) return 'a share threshold must be above 0 and at most 1';
  if (kind === 'spike' && threshold <= 1) return 'a spike threshold must be above 1 (for example 3 for three times the usual count)';
  if (kind === 'count' && threshold < 1) return 'a count threshold must be at least 1';
  return undefined;
}

/** Return the webhook origin without its path, which often holds a secret token. */
export function maskUrl(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.origin}/…`;
  } catch {
    return '…';
  }
}

export interface Evaluation {
  firing: boolean;
  value: number;
  count: number;
  total?: number;
  baseline?: number;
}

const parseFilter = (s: string | null): AlertFilter => {
  try {
    return s ? (JSON.parse(s) as AlertFilter) : {};
  } catch {
    return {};
  }
};

export async function evaluateRule(rule: Pick<Rule, 'siteId' | 'kind' | 'filter' | 'windowMin' | 'threshold' | 'minEvents'>, now = Date.now()): Promise<Evaluation> {
  const win = rule.windowMin * 60_000;
  const scope: Record<string, unknown> = { isDemo: false, ...(rule.siteId ? { siteId: rule.siteId } : {}) };
  const since = new Date(now - win);
  const count = await prisma.event.count({ where: { ...scope, ...rule.filter, timestamp: { gte: since } } });
  if (rule.kind === 'count') return { firing: count >= rule.threshold, value: count, count };
  if (rule.kind === 'share') {
    const total = await prisma.event.count({ where: { ...scope, timestamp: { gte: since } } });
    const value = total ? count / total : 0;
    return { firing: total >= rule.minEvents && value >= rule.threshold, value, count, total };
  }
  const before = await prisma.event.count({ where: { ...scope, ...rule.filter, timestamp: { gte: new Date(now - win * (BASELINE_WINDOWS + 1)), lt: since } } });
  const baseline = before / BASELINE_WINDOWS;
  const value = baseline > 0 ? count / baseline : count > 0 ? Infinity : 0;
  return { firing: count >= rule.minEvents && count >= rule.threshold * baseline, value, count, baseline };
}

export interface AlertMessage {
  type: 'trafficpulse.alert';
  status: 'firing' | 'resolved' | 'test';
  rule: { id: string; name: string; kind: AlertKind; windowMin: number; threshold: number; filter: AlertFilter };
  site: { id: string; domain: string } | null;
  value: number | null;
  count: number;
  total?: number;
  baseline?: number;
  at: string;
}

function escapeSlackMrkdwn(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function slackText(m: AlertMessage): string {
  const where = escapeSlackMrkdwn(m.site ? m.site.domain : 'all sites');
  const what = escapeSlackMrkdwn(Object.entries(m.rule.filter).map(([k, v]) => `${k}=${v}`).join(', ') || 'all events');
  const head = m.status === 'test' ? 'Test alert' : m.status === 'firing' ? 'Alert firing' : 'Alert resolved';
  let detail = `${m.count} events (${what}) in the last ${m.rule.windowMin} min`;
  if (m.rule.kind === 'share' && m.total !== undefined) detail += `, ${(((m.value ?? 0) * 100) | 0)}% of ${m.total}`;
  if (m.rule.kind === 'spike' && m.baseline !== undefined) detail += `, usual ${m.baseline.toFixed(1)}`;
  return `*${head}: ${escapeSlackMrkdwn(m.rule.name)}* (${where})\n${detail}. Threshold: ${m.rule.kind} ${m.rule.threshold}.`;
}

async function resolveAndPin(rawUrl: string): Promise<{ address: string; family: 4 | 6 }> {
  const u = new URL(rawUrl);
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  const ipType = isIP(host);
  if (ipType === 4 || ipType === 6) {
    if (process.env.ALERT_ALLOW_PRIVATE !== 'true' && isPrivateIp(host)) {
      throw new Error('webhook host resolved to a private address');
    }
    return { address: host, family: ipType };
  }
  const results = await dnsLookup(host, { all: true });
  if (!results.length) throw new Error('webhook host did not resolve');
  for (const r of results) {
    if (process.env.ALERT_ALLOW_PRIVATE !== 'true' && isPrivateIp(r.address)) {
      throw new Error('webhook host resolved to a private address');
    }
  }
  const first = results[0];
  return { address: first.address, family: first.family === 6 ? 6 : 4 };
}

function postPinned(url: string, headers: Record<string, string>, body: string, pinned: { address: string; family: 4 | 6 }): Promise<number> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const transport = u.protocol === 'https:' ? https : http;
    const req = transport.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: `${u.pathname}${u.search}`,
        method: 'POST',
        headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) },
        timeout: 10_000,
        lookup: (_hostname, options, cb) => {
          if (typeof options === 'object' && options && 'all' in options && options.all) {
            cb(null, [{ address: pinned.address, family: pinned.family }]);
          } else {
            cb(null, pinned.address, pinned.family);
          }
        },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('webhook request timed out'));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

export async function deliver(
  url: string,
  format: 'json' | 'slack',
  m: AlertMessage,
  fetchImpl?: typeof fetch,
  secret = process.env.ALERT_WEBHOOK_SECRET
): Promise<void> {
  const bad = checkWebhookUrl(url);
  if (bad) throw new Error(bad);
  const body = JSON.stringify(format === 'slack' ? { text: slackText(m) } : { ...m, value: Number.isFinite(m.value) ? m.value : null });
  const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': 'TrafficPulse-Alerts/1' };
  if (secret && format === 'json') {
    const t = Math.floor(Date.now() / 1000);
    headers['x-trafficpulse-signature'] = `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
  }
  if (fetchImpl) {
    const res = await fetchImpl(url, { method: 'POST', headers, body, redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    await res.body?.cancel().catch(() => {});
    if (res.status < 200 || res.status >= 300) throw new Error(`webhook answered ${res.status}`);
    return;
  }
  const pinned = await resolveAndPin(url);
  const status = await postPinned(url, headers, body, pinned);
  if (status < 200 || status >= 300) throw new Error(`webhook answered ${status}`);
}

export async function messageFor(rule: Rule, status: AlertMessage['status'], e: Partial<Evaluation>): Promise<AlertMessage> {
  const site = rule.siteId ? await prisma.site.findUnique({ where: { id: rule.siteId }, select: { id: true, domain: true } }) : null;
  return {
    type: 'trafficpulse.alert',
    status,
    rule: { id: rule.id, name: rule.name, kind: rule.kind, windowMin: rule.windowMin, threshold: rule.threshold, filter: rule.filter },
    site,
    value: e.value ?? null,
    count: e.count ?? 0,
    ...(e.total !== undefined ? { total: e.total } : {}),
    ...(e.baseline !== undefined ? { baseline: e.baseline } : {}),
    at: new Date().toISOString(),
  };
}

export function ruleFromRow(r: { id: string; name: string; siteId: string | null; kind: string; filter: string | null; windowMin: number; threshold: number; minEvents: number; cooldownMin: number; url: string; format: string; enabled: boolean; state: string; lastNotifiedAt: Date | null }): Rule {
  return { ...r, kind: r.kind as AlertKind, filter: parseFilter(r.filter), format: r.format === 'slack' ? 'slack' : 'json' };
}

export interface AlertRunResult {
  checked: number;
  fired: number;
  resolved: number;
  errors: number;
}

/**
 * Check all enabled rules once. Notify when a rule starts firing (limited by cooldown)
 * and when it resolves. Failed deliveries keep the previous state for retry.
 */
export async function runAlerts(opts: { now?: number; fetchImpl?: typeof fetch } = {}): Promise<AlertRunResult> {
  const now = opts.now ?? Date.now();
  const out: AlertRunResult = { checked: 0, fired: 0, resolved: 0, errors: 0 };
  let cursorId: string | undefined;
  while (true) {
    const rows = await prisma.alertRule.findMany({
      where: { enabled: true },
      orderBy: { id: 'asc' },
      take: 200,
      ...(cursorId ? { skip: 1, cursor: { id: cursorId } } : {}),
    });
    if (rows.length === 0) break;
    cursorId = rows[rows.length - 1].id;
    for (const row of rows) {
      const rule = ruleFromRow(row);
      out.checked++;
      try {
        const e = await evaluateRule(rule, now);
        let state = rule.state;
        let lastNotifiedAt = rule.lastNotifiedAt;
        let lastError: string | null = null;
        try {
          if (e.firing && state !== 'firing') {
            const cooled = !lastNotifiedAt || now - lastNotifiedAt.getTime() >= rule.cooldownMin * 60_000;
            if (cooled) {
              await deliver(rule.url, rule.format, await messageFor(rule, 'firing', e), opts.fetchImpl);
              state = 'firing';
              lastNotifiedAt = new Date(now);
              out.fired++;
            }
          } else if (!e.firing && state === 'firing') {
            await deliver(rule.url, rule.format, await messageFor(rule, 'resolved', e), opts.fetchImpl);
            state = 'ok';
            out.resolved++;
          }
        } catch (err) {
          lastError = (err instanceof Error ? err.message : String(err)).slice(0, 300);
          out.errors++;
          logger.warn('Alert delivery failed. Will retry on the next run.', { rule: rule.id, error: lastError });
        }
        try {
          await prisma.alertRule.update({
            where: { id: rule.id },
            data: { state, lastNotifiedAt, lastValue: Number.isFinite(e.value) ? e.value : null, lastCount: e.count, lastCheckedAt: new Date(now), lastError },
          });
        } catch (err) {
          if ((err as { code?: string })?.code !== 'P2025') throw err;
        }
      } catch (err) {
        out.errors++;
        logger.error('Alert check failed', { rule: rule.id, error: err instanceof Error ? err.message : String(err) });
      }
    }
    if (rows.length < 200) break;
  }
  return out;
}

export function startAlertWorker(intervalSec = Number(process.env.ALERT_INTERVAL_SEC) > 0 ? Number(process.env.ALERT_INTERVAL_SEC) : 60): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const r = await runAlerts();
      if (r.fired || r.resolved || r.errors) logger.info('Alert run', { ...r });
    } catch (err) {
      logger.error('Alert run failed', { error: err instanceof Error ? err.message : String(err) });
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, Math.max(10, intervalSec) * 1000);
  timer.unref?.();
  return () => clearInterval(timer);
}
