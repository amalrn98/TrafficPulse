import { logger } from './logger';
import type { ProcessedEvent } from './pipeline';

/**
 * Optional analytics sink: a copy of each stored event goes to ClickHouse over its HTTP
 * interface (INSERT ... FORMAT JSONEachRow) (DEC-037). The dashboard still reads from the
 * main database. Moving the reads is a follow-up (ROADMAP). Off unless CLICKHOUSE_URL is set.
 *
 * Only what the main database already holds is sent, and the IP is the masked one. A failed
 * insert never fails ingestion: rows wait in a bounded buffer and are retried. When the
 * buffer is full the oldest rows are dropped and counted in the log.
 */

export interface ClickHouseRow {
  event_id: string;
  site_id: string;
  ts: string;
  path: string;
  method: string;
  actor_type: string;
  actor_name: string;
  verification_status: string;
  category: string;
  confidence: number;
  decided_by: string;
  referral_type: string;
  referral_source: string;
  asn: number;
  network_type: string;
  client_os: string;
  client_browser: string;
  in_app: number;
  vendor_id: string;
  agent_mode: string;
  signature_status: string;
  edge_source: string;
  ja4: string;
  tls_version: string;
  alpn: string;
  ip_masked: string;
  is_demo: number;
  integration_tier: number;
}

export interface ClickHouseConfig {
  url: string;
  database?: string;
  table?: string;
  user?: string;
  password?: string;
  retentionDays?: number;
  batchSize?: number;
  flushMs?: number;
  maxBuffer?: number;
  timeoutMs?: number;
}

/** The table the sink writes to. TTL follows the dashboard's retention setting. */
export function createTableSql(database: string, table: string, retentionDays: number): string {
  const ttl = retentionDays > 0 ? `\nTTL toDateTime(ts) + INTERVAL ${Math.floor(retentionDays)} DAY` : '';
  return `CREATE TABLE IF NOT EXISTS ${database}.${table} (
  event_id String,
  site_id String,
  ts DateTime64(3, 'UTC'),
  path String,
  method LowCardinality(String),
  actor_type LowCardinality(String),
  actor_name String,
  verification_status LowCardinality(String),
  category LowCardinality(String),
  confidence Float32,
  decided_by LowCardinality(String),
  referral_type LowCardinality(String),
  referral_source String,
  asn UInt32,
  network_type LowCardinality(String),
  client_os LowCardinality(String),
  client_browser LowCardinality(String),
  in_app UInt8,
  vendor_id LowCardinality(String),
  agent_mode LowCardinality(String),
  signature_status LowCardinality(String),
  edge_source LowCardinality(String),
  ja4 String,
  tls_version LowCardinality(String),
  alpn LowCardinality(String),
  ip_masked String,
  is_demo UInt8,
  integration_tier UInt8
) ENGINE = MergeTree
PARTITION BY toYYYYMM(ts)
ORDER BY (site_id, ts, event_id)${ttl}`;
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

export class ClickHouseSink {
  private buffer: ClickHouseRow[] = [];
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> | null = null;
  private tableReady = false;
  private readonly deletedSites = new Set<string>();
  readonly database: string;
  readonly table: string;
  private readonly cfg: Required<Omit<ClickHouseConfig, 'user' | 'password'>> & { user?: string; password?: string };
  dropped = 0;

  constructor(config: ClickHouseConfig, private readonly fetchImpl: typeof fetch = fetch) {
    this.database = config.database || 'trafficpulse';
    this.table = config.table || 'events';
    if (!IDENT.test(this.database) || !IDENT.test(this.table)) {
      throw new Error('clickhouse: database and table names may only contain letters, digits, and underscores');
    }
    const parsed = new URL(config.url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('clickhouse: URL must use http or https');
    }
    const allowHttp = process.env.CLICKHOUSE_ALLOW_HTTP === 'true';
    if (process.env.NODE_ENV === 'production' && parsed.protocol !== 'https:' && !allowHttp) {
      throw new Error('clickhouse: HTTPS is required in production (set CLICKHOUSE_ALLOW_HTTP=true for private networks)');
    }
    this.cfg = {
      url: config.url.replace(/\/+$/, ''),
      database: this.database,
      table: this.table,
      user: config.user,
      password: config.password,
      retentionDays: config.retentionDays ?? 90,
      batchSize: config.batchSize ?? 500,
      flushMs: config.flushMs ?? 2000,
      maxBuffer: config.maxBuffer ?? 20_000,
      timeoutMs: config.timeoutMs ?? 5000,
    };
  }

  /** Queue one event. Never throws. */
  add(row: ClickHouseRow): void {
    this.deletedSites.delete(row.site_id);
    this.buffer.push(row);
    if (this.buffer.length > this.cfg.maxBuffer) {
      const over = this.buffer.length - this.cfg.maxBuffer;
      this.buffer.splice(0, over);
      this.dropped += over;
      logger.warn('ClickHouse buffer full. Dropped oldest rows.', { dropped: over, totalDropped: this.dropped });
    }
    if (this.buffer.length >= this.cfg.batchSize) void this.flush();
    else if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.flush();
      }, this.cfg.flushMs);
      this.timer.unref?.();
    }
  }

  /** Send buffered rows. Safe to call repeatedly. Failed rows stay for the next call. */
  flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    let ok = false;
    this.flushing = this.doFlush()
      .then((res) => {
        ok = res;
      })
      .finally(() => {
        this.flushing = null;
        if (ok && this.buffer.length >= this.cfg.batchSize) void this.flush();
      });
    return this.flushing;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = {};
    if (this.cfg.user) h['X-ClickHouse-User'] = this.cfg.user;
    if (this.cfg.password) h['X-ClickHouse-Key'] = this.cfg.password;
    return h;
  }

  private async post(query: string, body: string): Promise<void> {
    const url = `${this.cfg.url}/?query=${encodeURIComponent(query)}`;
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: this.headers(),
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(this.cfg.timeoutMs),
    });
    if (!res.ok) {
      const text = (await res.text().catch(() => '')).slice(0, 200);
      throw new Error(`clickhouse: HTTP ${res.status} ${text}`);
    }
    await res.body?.cancel().catch(() => {});
  }

  private async doFlush(): Promise<boolean> {
    if (this.buffer.length === 0) return false;
    try {
      if (!this.tableReady) {
        await this.post(`CREATE DATABASE IF NOT EXISTS ${this.database}`, '');
        await this.post(createTableSql(this.database, this.table, this.cfg.retentionDays), '');
        await this.post(`ALTER TABLE ${this.database}.${this.table} ADD COLUMN IF NOT EXISTS integration_tier UInt8`, '');
        if (this.cfg.retentionDays > 0) {
          await this.post(`ALTER TABLE ${this.database}.${this.table} MODIFY TTL toDateTime(ts) + INTERVAL ${Math.floor(this.cfg.retentionDays)} DAY`, '');
        }
        this.tableReady = true;
      }
      const batch = this.buffer.slice(0, this.cfg.batchSize);
      const sentSet = new Set(batch);
      await this.post(`INSERT INTO ${this.database}.${this.table} FORMAT JSONEachRow`, batch.map((r) => JSON.stringify(r)).join('\n'));
      // Remove only the exact row objects that were sent so concurrent deleteSite() calls stay safe.
      this.buffer = this.buffer.filter((r) => !sentSet.has(r));
      return true;
    } catch (err) {
      logger.warn('ClickHouse insert failed. Rows remain buffered.', { error: err instanceof Error ? err.message : String(err), buffered: this.buffer.length });
      if (!this.timer) {
        this.timer = setTimeout(() => {
          this.timer = null;
          void this.flush();
        }, Math.max(this.cfg.flushMs, 5000));
        this.timer.unref?.();
      }
      return false;
    }
  }

  /**
   * Delete all rows for one site. Waits for any active flush to finish first
   * so in-flight batches cannot re-insert rows after the DELETE mutation completes.
   */
  async deleteSite(siteId: string): Promise<void> {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(siteId)) throw new Error('clickhouse: unsupported site id');
    this.deletedSites.add(siteId);
    this.buffer = this.buffer.filter((r) => r.site_id !== siteId);
    if (this.flushing) {
      await this.flushing.catch(() => {});
      this.buffer = this.buffer.filter((r) => r.site_id !== siteId);
    }
    await this.post(`ALTER TABLE ${this.database}.${this.table} DELETE WHERE site_id = '${siteId}' SETTINGS mutations_sync = 1`, '');
  }

  get buffered(): number {
    return this.buffer.length;
  }
}

/** ClickHouse's default parser wants 'YYYY-MM-DD HH:MM:SS.mmm', not an ISO string with T and Z. */
export function chTime(d: Date): string {
  return d.toISOString().replace('T', ' ').replace('Z', '');
}

export function rowFromEvent(
  event: { id: string; siteId: string; timestamp: Date | string; path: string; method?: string | null; ip?: string | null; isDemo?: boolean | null; asn?: number | null; networkType?: string | null; referralSource?: string | null; actorName?: string | null; clientBrowser?: string | null; ja4?: string | null; tlsVersion?: string | null; alpn?: string | null; integrationTier?: number | null },
  p: ProcessedEvent
): ClickHouseRow {
  const ts = event.timestamp instanceof Date ? event.timestamp : new Date(event.timestamp);
  return {
    event_id: event.id,
    site_id: event.siteId,
    ts: chTime(Number.isNaN(ts.getTime()) ? new Date() : ts),
    path: event.path,
    method: event.method || '',
    actor_type: p.actorType,
    actor_name: event.actorName || '',
    verification_status: p.verificationStatus,
    category: p.category,
    confidence: p.confidence,
    decided_by: p.decidedBy || '',
    referral_type: p.referralType || '',
    referral_source: event.referralSource || '',
    asn: event.asn ?? 0,
    network_type: event.networkType || '',
    client_os: p.clientOs || '',
    client_browser: event.clientBrowser || '',
    in_app: p.inAppBrowser ? 1 : 0,
    vendor_id: p.vendorId || '',
    agent_mode: p.agentMode || '',
    signature_status: p.signatureStatus || '',
    edge_source: p.edgeSource || '',
    ja4: event.ja4 || '',
    tls_version: event.tlsVersion || '',
    alpn: event.alpn || '',
    ip_masked: event.ip || '',
    is_demo: event.isDemo ? 1 : 0,
    integration_tier: event.integrationTier ?? 0,
  };
}

export function sinkFromEnv(env: NodeJS.ProcessEnv = process.env): ClickHouseSink | undefined {
  if (!env.CLICKHOUSE_URL) return undefined;
  try {
    const days = Number(env.RETENTION_DAYS);
    return new ClickHouseSink({
      url: env.CLICKHOUSE_URL,
      database: env.CLICKHOUSE_DATABASE || undefined,
      table: env.CLICKHOUSE_TABLE || undefined,
      user: env.CLICKHOUSE_USER || undefined,
      password: env.CLICKHOUSE_PASSWORD || undefined,
      retentionDays: Number.isFinite(days) && days > 0 ? days : undefined,
    });
  } catch (err) {
    logger.error('ClickHouse sink disabled', { error: err instanceof Error ? err.message : String(err) });
    return undefined;
  }
}

const g = globalThis as unknown as { __tpClickhouse?: ClickHouseSink | null };

export function getClickHouseSink(): ClickHouseSink | undefined {
  if (g.__tpClickhouse === undefined) g.__tpClickhouse = sinkFromEnv() ?? null;
  return g.__tpClickhouse ?? undefined;
}
