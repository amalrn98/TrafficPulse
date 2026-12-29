import { createGzip } from 'zlib';
import { prisma } from './prisma';
import { logger } from './logger';
import { signV4, sha256Hex } from './sigv4';

/**
 * Warehouse exports (DEC-043).
 *
 * 1. Download: `GET /api/v1/export/events` streams one site's events as NDJSON or CSV.
 * 2. Object storage: with EXPORT_S3_* set and EXPORT_WORKER=true, each closed hour of events
 *    is written as gzipped NDJSON to an S3-compatible bucket (AWS S3, Cloudflare R2, Google
 *    Cloud Storage with HMAC keys, MinIO), one file per site and hour under
 *    `<prefix>events/site_id=<id>/dt=YYYY-MM-DD/hour=HH.ndjson.gz`. BigQuery, Snowflake,
 *    Redshift, Databricks and ClickHouse load such files directly. The key is fixed per hour,
 *    so a repeated run overwrites the same file.
 *
 * Both write the same columns. The IP is the masked one stored on the event. The referer
 * (it can carry query strings), raw client hints and the evidence scores are left out.
 */

export const EXPORT_FIELDS = [
  'id',
  'siteId',
  'timestamp',
  'path',
  'method',
  'statusCode',
  'durationMs',
  'actorType',
  'actorName',
  'actorFamily',
  'activityType',
  'verificationStatus',
  'confidence',
  'confidenceType',
  'trafficCategory',
  'botIdentifier',
  'intent',
  'vendorId',
  'agentMode',
  'referralType',
  'referralSource',
  'networkType',
  'asn',
  'ip',
  'userAgent',
  'clientOs',
  'clientBrowser',
  'clientMobile',
  'inAppBrowser',
  'inAppName',
  'signatureStatus',
  'signatureAgent',
  'integrationTier',
  'sessionId',
  'evidence',
  'modelName',
  'modelTop',
  'modelApplied',
] as const;

export type ExportRow = Record<(typeof EXPORT_FIELDS)[number], string | number | boolean | null | string[]>;

type EventLike = Record<string, unknown> & { timestamp: Date; evidence?: string | null };

export function exportRow(e: EventLike): ExportRow {
  const row = {} as ExportRow;
  for (const f of EXPORT_FIELDS) {
    const v = e[f];
    if (f === 'timestamp') row[f] = (v as Date).toISOString();
    else if (f === 'evidence') {
      try {
        row[f] = e.evidence ? (JSON.parse(e.evidence) as string[]) : [];
      } catch {
        row[f] = [];
      }
    } else row[f] = v === undefined ? null : (v as ExportRow[typeof f]);
  }
  return row;
}

export const CSV_HEADER = EXPORT_FIELDS.join(',');

/** One CSV line. Cells that a spreadsheet would read as a formula get a leading quote. */
export function csvLine(r: ExportRow): string {
  return EXPORT_FIELDS.map((f) => {
    const v = r[f];
    if (v === null || v === undefined) return '';
    let s = Array.isArray(v) ? v.join(' ') : String(v);
    if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(',');
}

const EXPORT_SELECT = Object.fromEntries(EXPORT_FIELDS.map((f) => [f, true])) as Record<(typeof EXPORT_FIELDS)[number], true>;

/** Page through one site's events in [from, to) ordered by (timestamp, id). */
export async function* eventPages(siteId: string, from: Date, to: Date, pageSize = 1000, max = Infinity): AsyncGenerator<EventLike[]> {
  let cursor: { timestamp: Date; id: string } | undefined;
  let sent = 0;
  while (sent < max) {
    const take = Math.min(pageSize, max - sent);
    const where: Record<string, unknown> = { siteId, isDemo: false, timestamp: { gte: from, lt: to } };
    if (cursor) {
      where.OR = [{ timestamp: { gt: cursor.timestamp } }, { timestamp: cursor.timestamp, id: { gt: cursor.id } }];
    }
    const rows = (await prisma.event.findMany({ where, select: EXPORT_SELECT, orderBy: [{ timestamp: 'asc' }, { id: 'asc' }], take })) as unknown as EventLike[];
    if (!rows.length) return;
    sent += rows.length;
    yield rows;
    if (rows.length < take) return;
    const last = rows[rows.length - 1];
    cursor = { timestamp: last.timestamp, id: last.id as string };
  }
}

// ---------------------------------------------------------------- object storage

export interface S3Config {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  prefix: string;
  intervalMs: number;
  /** Wait this long after an hour closes so late events are included. */
  lagMs: number;
  /** Starting timestamp for a site with no cursor yet. */
  start: Date;
}

export function s3FromEnv(env: NodeJS.ProcessEnv = process.env): S3Config | undefined {
  if (!env.EXPORT_S3_BUCKET) return undefined;
  const missing = ['EXPORT_S3_ENDPOINT', 'EXPORT_S3_ACCESS_KEY_ID', 'EXPORT_S3_SECRET_ACCESS_KEY'].filter((k) => !env[k]);
  if (missing.length) {
    logger.error('Warehouse export is off: missing settings', { missing });
    return undefined;
  }
  let parsedEndpoint: URL;
  try {
    parsedEndpoint = new URL(env.EXPORT_S3_ENDPOINT!);
  } catch {
    logger.error('Warehouse export is off: EXPORT_S3_ENDPOINT is not a valid URL');
    return undefined;
  }
  if (parsedEndpoint.username || parsedEndpoint.password) {
    logger.error('Warehouse export is off: EXPORT_S3_ENDPOINT must not contain credentials');
    return undefined;
  }
  if (parsedEndpoint.protocol !== 'https:' && !(parsedEndpoint.protocol === 'http:' && (env.NODE_ENV !== 'production' || env.EXPORT_S3_ALLOW_HTTP === 'true'))) {
    logger.error('Warehouse export is off: EXPORT_S3_ENDPOINT must use https (set EXPORT_S3_ALLOW_HTTP=true for a private MinIO)');
    return undefined;
  }
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(env.EXPORT_S3_BUCKET)) {
    logger.error('Warehouse export is off: EXPORT_S3_BUCKET is not a valid bucket name');
    return undefined;
  }
  let prefix = env.EXPORT_S3_PREFIX ?? 'trafficpulse/';
  if (prefix && !prefix.endsWith('/')) prefix += '/';
  if (!/^[A-Za-z0-9_./=-]*$/.test(prefix) || prefix.includes('..')) {
    logger.error('Warehouse export is off: EXPORT_S3_PREFIX may only contain letters, digits, and _ . / = -');
    return undefined;
  }
  const minutes = (v: string | undefined, d: number) => (Number(v) > 0 ? Number(v) : d) * 60_000;
  const start = env.EXPORT_START ? new Date(env.EXPORT_START) : new Date(Date.now() - 24 * 3600_000);
  return {
    endpoint: env.EXPORT_S3_ENDPOINT!.replace(/\/+$/, ''),
    bucket: env.EXPORT_S3_BUCKET,
    region: env.EXPORT_S3_REGION || 'us-east-1',
    accessKeyId: env.EXPORT_S3_ACCESS_KEY_ID!,
    secretAccessKey: env.EXPORT_S3_SECRET_ACCESS_KEY!,
    prefix,
    intervalMs: minutes(env.EXPORT_INTERVAL_MIN, 15),
    lagMs: minutes(env.EXPORT_LAG_MIN, 10),
    start: Number.isNaN(start.getTime()) ? new Date(Date.now() - 24 * 3600_000) : start,
  };
}

export function objectKey(prefix: string, siteId: string, hourStart: Date): string {
  const iso = hourStart.toISOString();
  return `${prefix}events/site_id=${siteId}/dt=${iso.slice(0, 10)}/hour=${iso.slice(11, 13)}.ndjson.gz`;
}

export async function putObject(cfg: S3Config, key: string, body: Buffer, fetchImpl: typeof fetch = fetch): Promise<void> {
  // Path-style URLs work on S3, R2, GCS, and MinIO.
  const url = new URL(`${cfg.endpoint}/${cfg.bucket}/${key}`);
  const headers = signV4({
    method: 'PUT',
    url,
    headers: { 'content-type': 'application/x-ndjson', 'content-encoding': 'gzip' },
    payloadSha256: sha256Hex(body),
    region: cfg.region,
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
  });
  delete headers.host;
  const res = await fetchImpl(url, { method: 'PUT', headers, body: new Uint8Array(body), redirect: 'manual', signal: AbortSignal.timeout(60_000) });
  if (!res.ok) {
    const text = (await res.text().catch(() => '')).slice(0, 300);
    throw new Error(`object storage PUT ${res.status}: ${text}`);
  }
  await res.body?.cancel().catch(() => {});
}

const HOUR = 3600_000;
const floorHour = (t: number) => Math.floor(t / HOUR) * HOUR;

async function gzipHour(siteId: string, from: Date, to: Date): Promise<{ rowCount: number; compressed: Buffer }> {
  const gzip = createGzip();
  const chunks: Buffer[] = [];
  let rowCount = 0;
  const done = new Promise<Buffer>((resolve, reject) => {
    gzip.on('data', (chunk: Buffer) => chunks.push(chunk));
    gzip.on('end', () => resolve(Buffer.concat(chunks)));
    gzip.on('error', reject);
  });
  try {
    for await (const page of eventPages(siteId, from, to)) {
      rowCount += page.length;
      const chunk = page.map((e) => JSON.stringify(exportRow(e))).join('\n') + '\n';
      if (!gzip.write(chunk)) {
        await new Promise<void>((resolve) => gzip.once('drain', resolve));
      }
    }
    gzip.end();
  } catch (err) {
    gzip.destroy(err instanceof Error ? err : new Error(String(err)));
    throw err;
  }
  const compressed = await done;
  return { rowCount, compressed };
}

export interface ExportRunResult {
  files: number;
  rows: number;
  sites: number;
  errors: number;
}

/**
 * Export every closed hour since each site's cursor. Processes at most maxHours
 * hours per site per run so a long backlog drains across runs.
 */
export async function runExport(cfg: S3Config, opts: { now?: number; maxHours?: number; fetchImpl?: typeof fetch } = {}): Promise<ExportRunResult> {
  const now = opts.now ?? Date.now();
  const until = floorHour(now - cfg.lagMs);
  const maxHours = opts.maxHours ?? 48;
  const result: ExportRunResult = { files: 0, rows: 0, sites: 0, errors: 0 };
  const sites = (await prisma.site.findMany({ where: { isDemo: false }, select: { id: true, createdAt: true } })) as { id: string; createdAt?: Date }[];
  for (const { id: siteId, createdAt } of sites) {
    result.sites++;
    const cur = await prisma.exportCursor.findUnique({ where: { siteId } });
    let from = cur ? cur.exportedUntil.getTime() : floorHour(Math.max(cfg.start.getTime(), createdAt?.getTime() ?? 0));
    let hours = 0;
    while (from + HOUR <= until && hours < maxHours) {
      const to = from + HOUR;
      try {
        const { rowCount, compressed } = await gzipHour(siteId, new Date(from), new Date(to));
        if (rowCount > 0) {
          await putObject(cfg, objectKey(cfg.prefix, siteId, new Date(from)), compressed, opts.fetchImpl);
          result.files++;
          result.rows += rowCount;
        }
        await prisma.exportCursor.upsert({ where: { siteId }, create: { siteId, exportedUntil: new Date(to) }, update: { exportedUntil: new Date(to) } });
      } catch (err) {
        result.errors++;
        logger.warn('Warehouse export failed. This hour will retry on the next run.', { siteId, hour: new Date(from).toISOString(), error: err instanceof Error ? err.message : String(err) });
        break;
      }
      from = to;
      hours++;
    }
  }
  return result;
}

/** Run the export on an interval. Enable EXPORT_WORKER=true in one process only. */
export function startExportWorker(cfg: S3Config): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const r = await runExport(cfg);
      if (r.files || r.errors) logger.info('Warehouse export run', { ...r });
    } catch (err) {
      logger.error('Warehouse export run failed', { error: err instanceof Error ? err.message : String(err) });
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, cfg.intervalMs);
  timer.unref?.();
  const initialTimer = setTimeout(tick, 5_000);
  initialTimer.unref?.();
  return () => {
    clearTimeout(initialTimer);
    clearInterval(timer);
  };
}
