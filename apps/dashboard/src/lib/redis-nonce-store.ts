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
 * store falls back to a per-process table (the same behaviour as without Redis) and logs
 * once per outage. PXAT needs Redis 6.2 or later.
 */
const CLAIM_SCRIPT = `
local existing = redis.call('GET', KEYS[1])
if not existing then
  redis.call('SET', KEYS[1], ARGV[1], 'PXAT', tonumber(ARGV[2]))
  return 'new'
end
if ARGV[3] ~= '' and existing == ARGV[3] then
  return 'same_event'
end
return 'replay'
`;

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
    const owner = eventId || '-';
    const pxat = Math.ceil(Math.max(expiresAtMs, nowMs + 1000));
    try {
      const result = await this.client.command(['EVAL', CLAIM_SCRIPT, 1, redisKey, owner, pxat, eventId || '']);
      this.markUp();
      if (result === 'new' || result === 'same_event' || result === 'replay') return result;
      throw new Error(`unexpected redis nonce reply: ${String(result)}`);
    } catch (err) {
      if (!this.down) {
        this.down = true;
        logger.warn('Redis nonce store unavailable. Falling back to in-memory table.', { error: err instanceof Error ? err.message : String(err) });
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
