import { EventEmitter } from 'events';

/**
 * Live dashboard updates (Phase 3). The ingestion pipeline calls publishEventStored after it
 * stores an event. The stream endpoint (/api/v1/analytics/stream) tells connected dashboards
 * that a site has new data, and the dashboard reloads its numbers.
 *
 * The notice carries no event data, only the site id, so nothing new is exposed. The bus is
 * per process. Events stored by another instance or by a queue worker in another process are
 * noticed by the stream's periodic check of the site's newest event (DEC-038).
 */
const g = globalThis as unknown as { __tpLiveBus?: EventEmitter };

export function liveBus(): EventEmitter {
  if (!g.__tpLiveBus) {
    g.__tpLiveBus = new EventEmitter();
    g.__tpLiveBus.setMaxListeners(0);
  }
  return g.__tpLiveBus;
}

export function publishEventStored(siteId: string): void {
  try {
    liveBus().emit('stored', siteId);
  } catch {
    // A listener error must never reach ingestion
  }
}

/** Server-Sent Events framing. Data is one line of JSON. */
export function sseFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export interface LiveStreamOptions {
  siteId: string;
  /** Returns a value that changes when the site has new events (checked every pollMs). */
  latest: () => Promise<string | null>;
  pollMs?: number;
  heartbeatMs?: number;
  /** Several stored events within this time produce one notice. */
  debounceMs?: number;
  /** The stream ends after this long. The client reconnects (bounds stale connections). */
  maxLifetimeMs?: number;
  signal?: AbortSignal;
  onClose?: () => void;
}

/**
 * Builds the stream body. Emits `ready` once, `changed` when the site has new data,
 * and a comment line as a heartbeat so proxies keep the connection open.
 */
export function createLiveStream(opts: LiveStreamOptions): ReadableStream<Uint8Array> {
  const pollMs = opts.pollMs ?? 5000;
  const heartbeatMs = opts.heartbeatMs ?? 15000;
  const debounceMs = opts.debounceMs ?? 1000;
  const maxLifetimeMs = opts.maxLifetimeMs ?? 10 * 60_000;
  const enc = new TextEncoder();
  let closed = false;
  const cleanups: Array<() => void> = [];

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (text: string) => {
        if (closed) return;
        try {
          controller.enqueue(enc.encode(text));
        } catch {
          close();
        }
      };
      const close = () => {
        if (closed) return;
        closed = true;
        for (const c of cleanups) c();
        try {
          controller.close();
        } catch {
          // already closed
        }
        opts.onClose?.();
      };

      let pending: NodeJS.Timeout | null = null;
      const notify = (reason: string) => {
        if (pending || closed) return;
        pending = setTimeout(() => {
          pending = null;
          send(sseFrame('changed', { siteId: opts.siteId, reason, at: new Date().toISOString() }));
        }, debounceMs);
      };
      cleanups.push(() => pending && clearTimeout(pending));

      const onStored = (siteId: string) => {
        if (siteId === opts.siteId) notify('stored');
      };
      liveBus().on('stored', onStored);
      cleanups.push(() => liveBus().off('stored', onStored));

      let last: string | null = null;
      try {
        last = await opts.latest();
      } catch {
        last = null;
      }
      if (closed) return;

      let polling = false;
      const poll = setInterval(async () => {
        if (closed || polling) return;
        polling = true;
        try {
          const now = await opts.latest();
          if (!closed && now !== last) {
            last = now;
            notify('poll');
          }
        } catch {
          // A failed check retries at the next interval.
        } finally {
          polling = false;
        }
      }, pollMs);
      cleanups.push(() => clearInterval(poll));

      const hb = setInterval(() => send(`: keepalive\n\n`), heartbeatMs);
      cleanups.push(() => clearInterval(hb));

      const life = setTimeout(() => {
        send(sseFrame('reconnect', {}));
        close();
      }, maxLifetimeMs);
      cleanups.push(() => clearTimeout(life));

      if (opts.signal) {
        if (opts.signal.aborted) return close();
        const onAbort = () => close();
        opts.signal.addEventListener('abort', onAbort);
        cleanups.push(() => opts.signal?.removeEventListener('abort', onAbort));
      }
      send('retry: 5000\n\n');
      send(sseFrame('ready', { siteId: opts.siteId }));
    },
    cancel() {
      if (closed) return;
      closed = true;
      for (const c of cleanups) c();
      opts.onClose?.();
    },
  });
}
