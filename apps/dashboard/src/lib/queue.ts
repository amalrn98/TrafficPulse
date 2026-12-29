import { hostname } from 'os';
import { randomUUID } from 'crypto';
import { RespClient, RespError, RespValue } from './redis';
import { logger } from './logger';
import type { IngestJob } from './pipeline';

/**
 * Event queue on Redis Streams (DEC-036). Off by default: the ingestion route classifies
 * and stores the event inside the request (INGEST_MODE=inline). With INGEST_MODE=queue the
 * route validates, authenticates and rate-limits, pushes the job and answers 202. A worker
 * (INGEST_WORKER=true, in any server process) does the enrichment, classification and
 * storage. That takes reverse DNS, key-directory fetches and database writes off the
 * request path.
 *
 * Delivery is at-least-once. Every job gets an idempotency key at enqueue time, so a
 * redelivery cannot create a second event and the Web Bot Auth retry check has an event id.
 * A message stays pending until the handler succeeded. Then it is acknowledged and deleted,
 * so the stream does not keep visitor data. A message that keeps failing is moved to a
 * dead-letter stream (without the address or headers) after `maxDeliveries` tries. A crash
 * or shutdown leaves messages pending, never lost, and another worker reclaims them.
 *
 * A job carries the visitor's unmasked IP, because the network checks need it. That makes
 * Redis a place where raw addresses exist briefly. See docs/PRIVACY.md.
 */

export interface QueueOptions {
  url: string;
  stream?: string;
  group?: string;
  deadStream?: string;
  /** Stop accepting jobs (enqueue throws, the route processes inline) at this length. */
  maxLength?: number;
  /** A pending message idle this long is reclaimed from a stuck or dead worker. */
  visibilityMs?: number;
  maxDeliveries?: number;
  concurrency?: number;
  batchSize?: number;
  blockMs?: number;
  consumer?: string;
}

const DEFAULTS = {
  stream: 'tp:ingest',
  group: 'tp-workers',
  deadStream: 'tp:ingest:dead',
  maxLength: 100_000,
  visibilityMs: 60_000,
  maxDeliveries: 5,
  concurrency: 4,
  batchSize: 20,
  blockMs: 2000,
};

export class QueueFullError extends Error {}

type Fields = Record<string, string>;

function fieldsOf(raw: RespValue): Fields {
  const out: Fields = {};
  if (Array.isArray(raw)) {
    for (let i = 0; i + 1 < raw.length; i += 2) out[String(raw[i])] = String(raw[i + 1]);
  }
  return out;
}

/** [[id, [field, value, ...]], ...] */
function messagesOf(raw: RespValue): Array<{ id: string; fields: Fields }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ id: string; fields: Fields }> = [];
  for (const m of raw) {
    if (Array.isArray(m) && typeof m[0] === 'string') out.push({ id: m[0], fields: fieldsOf(m[1]) });
  }
  return out;
}

export class RedisStreamQueue {
  readonly opts: Required<Omit<QueueOptions, 'url'>> & { url: string };
  private readonly client: RespClient;
  private lenCache = { at: 0, value: 0 };
  private stopping = false;
  private loop: Promise<void> | null = null;
  private reader: RespClient | null = null;
  private groupReady = false;

  constructor(options: QueueOptions, client?: RespClient) {
    this.opts = {
      ...DEFAULTS,
      ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)),
      consumer: options.consumer ?? `${hostname()}-${process.pid}-${randomUUID().slice(0, 6)}`,
    } as QueueOptions & typeof this.opts;
    this.client = client ?? new RespClient(options.url, { timeoutMs: 1000, connectTimeoutMs: 1000 });
  }

  /** Adds a job. Throws when Redis is unreachable or the queue is full. The caller then processes inline. */
  async enqueue(job: IngestJob): Promise<{ idempotencyKey: string }> {
    const idempotencyKey = job.idempotencyKey || `q_${randomUUID()}`;
    const length = await this.length();
    if (length >= this.opts.maxLength) throw new QueueFullError(`queue holds ${length} jobs`);
    await this.client.command(['XADD', this.opts.stream, '*', 'job', JSON.stringify({ ...job, idempotencyKey })]);
    this.lenCache.value += 1;
    return { idempotencyKey };
  }

  /** Stream length, cached for one second so a busy site does not issue XLEN per request. */
  async length(): Promise<number> {
    const now = Date.now();
    if (now - this.lenCache.at > 1000) {
      const n = await this.client.command(['XLEN', this.opts.stream]);
      this.lenCache = { at: now, value: typeof n === 'number' ? n : 0 };
    }
    return this.lenCache.value;
  }

  /** Starts consuming. The handler must be idempotent (delivery is at-least-once). */
  start(handler: (job: IngestJob) => Promise<void>): void {
    if (this.loop) return;
    this.stopping = false;
    this.reader = new RespClient(this.opts.url, { timeoutMs: this.opts.blockMs + 3000, connectTimeoutMs: 1000 });
    this.loop = this.run(handler).catch((err) => logger.error('Ingest worker stopped', { error: err instanceof Error ? err.message : String(err) }));
  }

  /** Stops after the current batch. Unprocessed messages stay pending. */
  async stop(): Promise<void> {
    this.stopping = true;
    await this.loop;
    this.loop = null;
    this.reader?.close();
    this.reader = null;
    this.client.close();
  }

  private async ensureGroup(client: RespClient): Promise<void> {
    if (this.groupReady) return;
    try {
      await client.command(['XGROUP', 'CREATE', this.opts.stream, this.opts.group, '0', 'MKSTREAM']);
    } catch (err) {
      if (!(err instanceof RespError && err.message.startsWith('BUSYGROUP'))) throw err;
    }
    this.groupReady = true;
  }

  private async run(handler: (job: IngestJob) => Promise<void>): Promise<void> {
    let lastReclaim = 0;
    let backoffMs = 250;
    logger.info('Ingest worker started', { stream: this.opts.stream, consumer: this.opts.consumer });
    while (!this.stopping) {
      try {
        const reader = this.reader as RespClient;
        await this.ensureGroup(reader);
        if (Date.now() - lastReclaim >= Math.min(this.opts.visibilityMs, 10_000)) {
          lastReclaim = Date.now();
          await this.reclaim(reader, handler);
        }
        const reply = await reader.command(
          ['XREADGROUP', 'GROUP', this.opts.group, this.opts.consumer, 'COUNT', this.opts.batchSize, 'BLOCK', this.opts.blockMs, 'STREAMS', this.opts.stream, '>'],
          this.opts.blockMs + 3000
        );
        backoffMs = 250;
        const batch = Array.isArray(reply) && Array.isArray(reply[0]) ? messagesOf((reply[0] as RespValue[])[1]) : [];
        await this.processBatch(reader, batch, handler);
      } catch (err) {
        if (this.stopping) break;
        logger.warn('Ingest worker error; retrying', { error: err instanceof Error ? err.message : String(err), retryInMs: backoffMs });
        this.groupReady = false;
        await new Promise((r) => setTimeout(r, backoffMs));
        backoffMs = Math.min(backoffMs * 2, 10_000);
      }
    }
  }

  private async processBatch(client: RespClient, batch: Array<{ id: string; fields: Fields }>, handler: (job: IngestJob) => Promise<void>): Promise<void> {
    let next = 0;
    const workers = Array.from({ length: Math.min(this.opts.concurrency, batch.length) }, async () => {
      while (next < batch.length) {
        const m = batch[next++];
        await this.handle(client, m, handler);
      }
    });
    await Promise.all(workers);
  }

  private async handle(client: RespClient, m: { id: string; fields: Fields }, handler: (job: IngestJob) => Promise<void>): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(m.fields.job);
    } catch {
      await this.deadLetter(client, m.id, undefined, 'unreadable_job', 0);
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      await this.deadLetter(client, m.id, undefined, 'unreadable_job', 0);
      return;
    }
    const job = parsed as IngestJob;
    try {
      await handler(job);
    } catch (err) {
      // Leave the message pending so another worker reclaims and retries it.
      logger.warn('Ingest job failed. It remains pending for retry.', { id: m.id, requestId: job.requestId, error: err instanceof Error ? err.message : String(err) });
      return;
    }
    await this.finish(client, m.id);
  }

  private async finish(client: RespClient, id: string): Promise<void> {
    await client.command(['XACK', this.opts.stream, this.opts.group, id]);
    await client.command(['XDEL', this.opts.stream, id]);
    this.lenCache.value = Math.max(0, this.lenCache.value - 1);
  }

  private async deadLetter(client: RespClient, id: string, job: IngestJob | undefined, reason: string, deliveries: number): Promise<void> {
    // Store only metadata needed for diagnosis. Never include IP, headers, or User-Agent.
    await client.command([
      'XADD', this.opts.deadStream, 'MAXLEN', '~', 1000, '*',
      'reason', reason, 'deliveries', deliveries, 'siteId', job?.site?.id ?? '', 'requestId', job?.requestId ?? '', 'idempotencyKey', job?.idempotencyKey ?? '', 'at', new Date().toISOString(),
    ]);
    logger.error('Ingest job dead-lettered', { id, reason, deliveries, siteId: job?.site?.id, requestId: job?.requestId });
    await this.finish(client, id);
  }

  /** Reclaim messages that stayed pending without acknowledgement for visibilityMs. */
  private async reclaim(client: RespClient, handler: (job: IngestJob) => Promise<void>): Promise<void> {
    const pending = await client.command(['XPENDING', this.opts.stream, this.opts.group, 'IDLE', this.opts.visibilityMs, '-', '+', this.opts.batchSize]);
    if (!Array.isArray(pending) || pending.length === 0) return;
    for (const entry of pending) {
      if (this.stopping) return;
      if (!Array.isArray(entry)) continue;
      const id = String(entry[0]);
      const deliveries = Number(entry[3]) || 0;
      const claimed = messagesOf(await client.command(['XCLAIM', this.opts.stream, this.opts.group, this.opts.consumer, this.opts.visibilityMs, id]));
      if (claimed.length === 0) {
        // Another worker may have claimed the job first. Never XACK here.
        logger.debug('Ingest reclaim skipped because XCLAIM returned no entry', { id });
        continue;
      }
      const m = claimed[0];
      if (deliveries >= this.opts.maxDeliveries) {
        let job: IngestJob | undefined;
        try {
          const parsed = JSON.parse(m.fields.job);
          job = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as IngestJob) : undefined;
        } catch {
          job = undefined;
        }
        await this.deadLetter(client, m.id, job, 'max_deliveries', deliveries);
        continue;
      }
      await this.handle(client, m, handler);
    }
  }
}

/** Return the configured queue, or undefined in inline mode. */
export function queueFromEnv(env: NodeJS.ProcessEnv = process.env): RedisStreamQueue | undefined {
  if ((env.INGEST_MODE || 'inline') !== 'queue') return undefined;
  if (!env.REDIS_URL) {
    logger.error('INGEST_MODE=queue needs REDIS_URL. Processing events inline instead.');
    return undefined;
  }
  const posInt = (v: string | undefined) => {
    if (v === undefined || v === '') return undefined;
    const n = Number(v);
    return Number.isInteger(n) && n > 0 ? n : undefined;
  };
  return new RedisStreamQueue({
    url: env.REDIS_URL,
    stream: env.INGEST_STREAM || undefined,
    maxLength: posInt(env.INGEST_QUEUE_MAX_LENGTH),
    visibilityMs: posInt(env.INGEST_VISIBILITY_MS),
    maxDeliveries: posInt(env.INGEST_MAX_DELIVERIES),
    concurrency: posInt(env.INGEST_WORKER_CONCURRENCY),
  });
}

const g = globalThis as unknown as { __tpQueue?: RedisStreamQueue | null };

/** One queue per process. */
export function getQueue(): RedisStreamQueue | undefined {
  if (g.__tpQueue === undefined) g.__tpQueue = queueFromEnv() ?? null;
  return g.__tpQueue ?? undefined;
}
