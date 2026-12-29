import { maskIpAddress } from './ip-utils';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  timestamp: string;
  level: LogLevel;
  requestId?: string;
  message: string;
  path?: string;
  method?: string;
  statusCode?: number;
  durationMs?: number;
  siteId?: string;
  actorType?: string;
  clientIp?: string;
  errorCode?: string;
  [key: string]: unknown;
}

function sanitizeUrl(raw: string): string {
  // Strip userinfo (https://user:pass@host) before query and fragment.
  const withoutCreds = raw.replace(/^(https?:\/\/)[^/@\s]+@/i, '$1');
  const cut = withoutCreds.search(/[?#]/);
  return cut >= 0 ? withoutCreds.slice(0, cut) : withoutCreds;
}

function sanitizeValue(value: unknown, seen: WeakSet<object>, depth: number): unknown {
  if (depth > 6) return '[MAX_DEPTH]';
  if (typeof value === 'bigint') return value.toString();
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Error) {
    return { name: value.name, message: value.message };
  }
  if (value instanceof Date) return value.toISOString();
  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => sanitizeValue(item, seen, depth + 1));
  }
  return sanitizeMetadata(value as Record<string, unknown>, seen, depth + 1);
}

/**
 * Strips PII, authentication headers, cookies, and secrets from log metadata.
 */
function sanitizeMetadata(
  meta: Record<string, unknown>,
  seen: WeakSet<object> = new WeakSet(),
  depth = 0
): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(meta)) {
    const lowerKey = key.toLowerCase();

    if (
      lowerKey.includes('key') ||
      lowerKey.includes('token') ||
      lowerKey.includes('secret') ||
      lowerKey.includes('password') ||
      lowerKey.includes('authorization') ||
      lowerKey.includes('cookie')
    ) {
      sanitized[key] = '[REDACTED]';
      continue;
    }

    if (lowerKey === 'clientip' || lowerKey === 'ip') {
      sanitized[key] = typeof value === 'string' ? maskIpAddress(value) : '[REDACTED]';
      continue;
    }

    if (lowerKey === 'path' || lowerKey === 'url') {
      if (typeof value === 'string') {
        sanitized[key] = sanitizeUrl(value);
        continue;
      }
    }

    sanitized[key] = sanitizeValue(value, seen, depth);
  }

  return sanitized;
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  } catch {
    return JSON.stringify({ timestamp: new Date().toISOString(), level: 'error', message: 'Log serialization failed' });
  }
}

function outputLog(level: LogLevel, message: string, meta: Record<string, unknown> = {}) {
  const entry: LogEntry = {
    timestamp: new Date().toISOString(),
    level,
    message,
    ...sanitizeMetadata(meta),
  };

  const jsonString = safeStringify(entry);

  if (level === 'error') {
    console.error(jsonString);
  } else if (level === 'warn') {
    console.warn(jsonString);
  } else {
    console.log(jsonString);
  }
}

export const logger = {
  debug: (message: string, meta?: Record<string, unknown>) => outputLog('debug', message, meta),
  info: (message: string, meta?: Record<string, unknown>) => outputLog('info', message, meta),
  warn: (message: string, meta?: Record<string, unknown>) => outputLog('warn', message, meta),
  error: (message: string, meta?: Record<string, unknown>) => outputLog('error', message, meta),
};

