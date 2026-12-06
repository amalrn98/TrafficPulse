import { MemoryNonceStore, NonceClaim, NonceStore } from '@trafficpulse/classifier/server';
import { RespClient } from './redis';
import { logger } from './logger';

/**
 * Web Bot Auth nonces shared between server instances (DEC-035). A replayed signature is
 * caught even when it reaches another instance than the first request, and a restart no
 * longer forgets the table.
 *
 * One key per nonce: SET key <event id> NX PXAT <expiry>. If the key exists, the stored
 * event id tells a retry of the same event from a replay. When Redis is unreachable the
 * store falls back to a per-process table (the same behavior as without Redis) and logs
 * once per outage. PXAT needs Redis 6.2 or later.
 */
export class RedisNonceStore implements NonceStore {
  private readonly client: RespClient;
  private readonly fallback: MemoryNonceStore;
  private down = false;

  constructor(url: string, private readonly prefix = 'tp:wba:nonce:', fallbackCapacity = 10_000, client?: RespClient) {
    this.client = client ?? new RespClient(url, { timeoutMs: 500, connectTimeoutMs: 500 });
    this.fallback = new MemoryNonceStore(fallbackCapacity);
  }

  async claim(key: string, expiresAtMs: number, eventId: string | undefined, nowMs: number): Promise<NonceClaim> {
    const redisKey = this.prefix + key;
    const owner = eventId ?? '-';
    try {
      const set = await this.client.command(['SET', redisKey, owner, 'NX', 'PXAT', Math.max(expiresAtMs, nowMs + 1000)]);
      this.markUp();
      if (set === 'OK') return 'new';
      const existing = await this.client.command(['GET', redisKey]);
      if (existing === null) return 'new'; // expired between the two commands
      return eventId !== undefined && existing === eventId ? 'same_event' : 'replay';
    } catch (err) {
      if (!this.down) {
        this.down = true;
        logger.warn('Redis nonce store unavailable; using the in-memory table', { error: err instanceof Error ? err.message : String(err) });
      }
      return this.fallback.claim(key, expiresAtMs, eventId, nowMs);
    }
  }

  clear(): void {
    this.fallback.clear();
  }

  close(): void {
    this.client.close();
  }

  private markUp(): void {
    if (this.down) {
      this.down = false;
      logger.info('Redis nonce store is back');
    }
  }
}
