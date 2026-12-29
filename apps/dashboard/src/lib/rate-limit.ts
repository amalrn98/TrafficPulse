/**
 * Pluggable rate limiter with in-memory and persistent Redis RESP2 backends.
 * Protects ingestion endpoints per site and per IP address without external dependencies.
 */

import { createHash } from 'crypto';
import { RespClient, RespError } from './redis';
import { logger } from './logger';

export interface RateLimitCheckResult {
  allowed: boolean;
  remaining: number;
  retryAfterSec?: number;
}

export interface RateLimiterStore {
  check(key: string): Promise<RateLimitCheckResult> | RateLimitCheckResult;
}

interface RateLimitEntry {
  tokens: number;
  lastRefill: number;
}

export interface RateLimitConfig {
  maxTokens: number;
  refillRatePerSec: number;
  timeoutMs?: number;
}

const TOKEN_BUCKET_LUA = `
local key = KEYS[1]
local maxTokens = tonumber(ARGV[1])
local refillRate = tonumber(ARGV[2])
local nowMs = tonumber(ARGV[3])
local data = redis.call('HMGET', key, 'tokens', 'lastRefill')
local tokens = tonumber(data[1])
local lastRefill = tonumber(data[2])
if tokens == nil or lastRefill == nil then
  tokens = maxTokens
  lastRefill = nowMs
else
  local elapsedSec = math.max(0, (nowMs - lastRefill) / 1000.0)
  tokens = math.min(maxTokens, tokens + (elapsedSec * refillRate))
  lastRefill = nowMs
end
local allowed = 0
local retryAfterSec = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
else
  retryAfterSec = math.ceil((1 - tokens) / refillRate)
end
local ttlSec = math.max(60, math.ceil((maxTokens / refillRate) * 2))
redis.call('HSET', key, 'tokens', tostring(tokens), 'lastRefill', tostring(lastRefill))
redis.call('EXPIRE', key, ttlSec)
return { allowed, math.floor(tokens), retryAfterSec }
`.trim();

const TOKEN_BUCKET_SHA = createHash('sha1').update(TOKEN_BUCKET_LUA).digest('hex');

export class MemoryRateLimiter implements RateLimiterStore {
  private buckets = new Map<string, RateLimitEntry>();
  private maxTokens: number;
  private refillRatePerSec: number;
  private cleanupInterval: NodeJS.Timeout | null = null;
  private static readonly MAX_BUCKETS = 100_000;

  constructor(config: RateLimitConfig = { maxTokens: 120, refillRatePerSec: 20 }) {
    this.maxTokens = config.maxTokens;
    this.refillRatePerSec = config.refillRatePerSec;

    if (typeof setInterval !== 'undefined') {
      this.cleanupInterval = setInterval(() => this.cleanup(), 5 * 60 * 1000);
      this.cleanupInterval.unref?.();
    }
  }

  public check(key: string): RateLimitCheckResult {
    const now = Date.now();
    let entry = this.buckets.get(key);

    if (!entry) {
      if (this.buckets.size >= MemoryRateLimiter.MAX_BUCKETS) {
        this.evictOldest();
      }
      entry = { tokens: this.maxTokens, lastRefill: now };
      this.buckets.set(key, entry);
    } else {
      const elapsedSec = (now - entry.lastRefill) / 1000;
      const refilled = elapsedSec * this.refillRatePerSec;
      entry.tokens = Math.min(this.maxTokens, entry.tokens + refilled);
      entry.lastRefill = now;
      // Refresh Map insertion order so eviction drops least recently used buckets.
      this.buckets.delete(key);
      this.buckets.set(key, entry);
    }

    if (entry.tokens >= 1) {
      entry.tokens -= 1;
      return {
        allowed: true,
        remaining: Math.floor(entry.tokens),
      };
    }

    const missingTokens = 1 - entry.tokens;
    const retryAfterSec = Math.ceil(missingTokens / this.refillRatePerSec);

    return {
      allowed: false,
      remaining: 0,
      retryAfterSec,
    };
  }

  /** Remove buckets that would already be full by now. */
  private cleanup(): void {
    const now = Date.now();
    for (const [key, entry] of this.buckets.entries()) {
      const refilled = entry.tokens + ((now - entry.lastRefill) / 1000) * this.refillRatePerSec;
      if (refilled >= this.maxTokens) {
        this.buckets.delete(key);
      }
    }
  }

  /** Drop the least recently used 10% of buckets when capacity is reached. */
  private evictOldest(): void {
    const drop = Math.ceil(MemoryRateLimiter.MAX_BUCKETS * 0.1);
    let i = 0;
    for (const key of this.buckets.keys()) {
      this.buckets.delete(key);
      if (++i >= drop) break;
    }
  }
}

/**
 * Distributed Redis rate limiter using a persistent RESP2 client and EVALSHA.
 * Falls back to local memory limiting with throttled warning logs when Redis fails.
 */
export class RedisRateLimiter implements RateLimiterStore {
  private memoryFallback: MemoryRateLimiter;
  private client?: RespClient;
  private maxTokens: number;
  private refillRatePerSec: number;
  private lastWarnAt = 0;
  private scriptLoaded = false;

  constructor(redisUrl?: string, config: RateLimitConfig = { maxTokens: 120, refillRatePerSec: 30, timeoutMs: 150 }) {
    this.maxTokens = config.maxTokens;
    this.refillRatePerSec = config.refillRatePerSec;
    this.memoryFallback = new MemoryRateLimiter(config);
    if (redisUrl) {
      this.client = new RespClient(redisUrl, {
        timeoutMs: config.timeoutMs ?? 150,
        connectTimeoutMs: config.timeoutMs ?? 150,
      });
    }
  }

  public async check(key: string): Promise<RateLimitCheckResult> {
    if (!this.client) {
      return this.memoryFallback.check(key);
    }

    try {
      const res = await this.evalTokenBucket(`tp:rl:${key}`);
      if (!res) {
        return this.memoryFallback.check(key);
      }
      const [allowedFlag, remaining, retryAfterSec] = res;
      if (allowedFlag === 1) {
        return { allowed: true, remaining };
      }
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.max(1, retryAfterSec),
      };
    } catch (err) {
      const now = Date.now();
      if (now - this.lastWarnAt > 60_000) {
        this.lastWarnAt = now;
        logger.warn('Redis rate limiter unavailable. Falling back to in-memory limiting.', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return this.memoryFallback.check(key);
    }
  }

  private async evalTokenBucket(redisKey: string): Promise<[number, number, number] | null> {
    if (!this.client) return null;
    const args = ['1', redisKey, String(this.maxTokens), String(this.refillRatePerSec), String(Date.now())];
    let reply: unknown;
    if (this.scriptLoaded) {
      try {
        reply = await this.client.command(['EVALSHA', TOKEN_BUCKET_SHA, ...args]);
      } catch (err) {
        if (err instanceof RespError && err.message.startsWith('NOSCRIPT')) {
          this.scriptLoaded = false;
        } else {
          throw err;
        }
      }
    }
    if (!this.scriptLoaded) {
      reply = await this.client.command(['EVAL', TOKEN_BUCKET_LUA, ...args]);
      this.scriptLoaded = true;
    }
    if (
      Array.isArray(reply) &&
      reply.length >= 3 &&
      typeof reply[0] === 'number' &&
      typeof reply[1] === 'number' &&
      typeof reply[2] === 'number'
    ) {
      return [reply[0], reply[1], reply[2]];
    }
    return null;
  }

  public close(): void {
    this.client?.close();
  }
}

function positiveIntEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export function createRateLimiter(config: RateLimitConfig = { maxTokens: 120, refillRatePerSec: 30 }): RateLimiterStore {
  const redisUrl = process.env.REDIS_URL;
  if (redisUrl) {
    return new RedisRateLimiter(redisUrl, config);
  }
  return new MemoryRateLimiter(config);
}

// Per-IP ingestion rate limiter.
export const ingestionRateLimiter = createRateLimiter({
  maxTokens: 120,
  refillRatePerSec: 30,
});

// Separate limiter for invalid or unverified API key attempts before running scrypt.
export const invalidKeyRateLimiter = createRateLimiter({
  maxTokens: 20,
  refillRatePerSec: 2,
});

// Per-site ceiling applied after resolving the site so unknown siteIds never allocate buckets.
export const siteRateLimiter = createRateLimiter({
  maxTokens: positiveIntEnv(process.env.INGEST_SITE_BURST, 1200),
  refillRatePerSec: positiveIntEnv(process.env.INGEST_SITE_RPS, 300),
});
