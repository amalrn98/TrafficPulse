import net from 'net';
import tls from 'tls';

/**
 * A small Redis client (RESP2) over one persistent connection, with no npm dependency
 * (the rate limiter in rate-limit.ts avoids one too). It supports what the nonce store and
 * the event queue need: commands with string or number arguments, replies of every RESP2
 * type including nested arrays and nil, a per-command timeout, and a reconnect on the next
 * command after the connection drops. Commands on one client are answered in order, so a
 * blocking command (XREADGROUP with BLOCK) needs a client of its own.
 */

export class RespError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RespError';
  }
}

export type RespValue = string | number | null | RespError | RespValue[];

/** Largest bulk string or array accepted from the server (guards memory on a bad stream). */
const MAX_BULK_BYTES = 64 * 1024 * 1024;
const MAX_ARRAY_LENGTH = 1_000_000;
const MAX_LINE_BYTES = 64 * 1024;

export class RespProtocolError extends Error {}

/**
 * Incremental RESP2 parser. push() consumes bytes split at any boundary and
 * returns completed replies in order.
 */
export class RespParser {
  private buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): RespValue[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out: RespValue[] = [];
    let offset = 0;
    for (;;) {
      const parsed = this.parseAt(offset);
      if (!parsed) break;
      out.push(parsed.value);
      offset = parsed.next;
    }
    this.buf = offset >= this.buf.length ? Buffer.alloc(0) : this.buf.subarray(offset);
    return out;
  }

  /** Bytes held back waiting for the rest of a reply. */
  get pending(): number {
    return this.buf.length;
  }

  private parseAt(offset: number): { value: RespValue; next: number } | null {
    if (offset >= this.buf.length) return null;
    const type = String.fromCharCode(this.buf[offset]);
    const end = this.buf.indexOf('\r\n', offset + 1, 'latin1');
    if (end < 0) {
      if (this.buf.length - offset > MAX_LINE_BYTES) {
        throw new RespProtocolError('RESP line exceeds maximum length');
      }
      return null;
    }
    if (end - offset > MAX_LINE_BYTES) {
      throw new RespProtocolError('RESP line exceeds maximum length');
    }
    const line = this.buf.toString('utf8', offset + 1, end);
    const afterLine = end + 2;
    switch (type) {
      case '+':
        return { value: line, next: afterLine };
      case '-':
        return { value: new RespError(line), next: afterLine };
      case ':': {
        const n = Number(line);
        if (!Number.isSafeInteger(n)) throw new RespProtocolError(`bad integer reply: ${line.slice(0, 40)}`);
        return { value: n, next: afterLine };
      }
      case '$': {
        const len = Number(line);
        if (!Number.isInteger(len) || len < -1 || len > MAX_BULK_BYTES) throw new RespProtocolError(`bad bulk length: ${line.slice(0, 40)}`);
        if (len === -1) return { value: null, next: afterLine };
        if (this.buf.length < afterLine + len + 2) return null;
        if (this.buf[afterLine + len] !== 0x0d || this.buf[afterLine + len + 1] !== 0x0a) {
          throw new RespProtocolError('bulk string missing trailing CRLF');
        }
        return { value: this.buf.toString('utf8', afterLine, afterLine + len), next: afterLine + len + 2 };
      }
      case '*': {
        const count = Number(line);
        if (!Number.isInteger(count) || count < -1 || count > MAX_ARRAY_LENGTH) throw new RespProtocolError(`bad array length: ${line.slice(0, 40)}`);
        if (count === -1) return { value: null, next: afterLine };
        const items: RespValue[] = [];
        let next = afterLine;
        for (let i = 0; i < count; i++) {
          const item = this.parseAt(next);
          if (!item) return null;
          items.push(item.value);
          next = item.next;
        }
        return { value: items, next };
      }
      default:
        throw new RespProtocolError(`unknown reply type: ${JSON.stringify(type)}`);
    }
  }
}

export function encodeCommand(args: Array<string | number>): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`)];
  for (const a of args) {
    const b = Buffer.from(String(a), 'utf8');
    parts.push(Buffer.from(`$${b.length}\r\n`), b, Buffer.from('\r\n'));
  }
  return Buffer.concat(parts);
}

interface Pending {
  resolve: (v: RespValue) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

export interface RespClientOptions {
  /** Default per-command timeout. */
  timeoutMs?: number;
  /** Connect timeout. */
  connectTimeoutMs?: number;
}

export class RespClient {
  private socket: net.Socket | null = null;
  private connecting: Promise<void> | null = null;
  private parser = new RespParser();
  private pending: Pending[] = [];
  private readonly timeoutMs: number;
  private readonly connectTimeoutMs: number;

  constructor(private readonly url: string, options: RespClientOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 1000;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 1000;
  }

  /** Send one command and resolve with its reply. Reject with RespError on an error reply. */
  async command(args: Array<string | number>, timeoutMs: number = this.timeoutMs): Promise<RespValue> {
    await this.connect();
    const socket = this.socket;
    if (!socket) throw new Error('redis: not connected');
    return new Promise<RespValue>((resolve, reject) => {
      const timer = setTimeout(() => {
        // Drop the connection so a late reply cannot match a different command.
        this.reset(new Error('redis: command timed out'));
      }, timeoutMs);
      this.pending.push({ resolve, reject, timer });
      socket.write(encodeCommand(args));
    });
  }

  close(): void {
    this.reset(new Error('redis: closed'));
  }

  private connect(): Promise<void> {
    if (this.socket && !this.socket.destroyed) return Promise.resolve();
    if (this.connecting) return this.connecting;
    this.connecting = this.open().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private open(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let parsed: URL;
      try {
        parsed = new URL(this.url);
      } catch {
        reject(new Error('redis: invalid URL'));
        return;
      }
      if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
        reject(new Error('redis: URL must use redis: or rediss:'));
        return;
      }
      const isTls = parsed.protocol === 'rediss:';
      const host = parsed.hostname || '127.0.0.1';
      const cleanHost = host.replace(/^\[|\]$/g, '');
      const port = parsed.port ? parseInt(parsed.port, 10) : 6379;
      const password = parsed.password ? decodeURIComponent(parsed.password) : '';
      const username = parsed.username ? decodeURIComponent(parsed.username) : '';
      const db = parsed.pathname && parsed.pathname.length > 1 ? parseInt(parsed.pathname.slice(1), 10) : 0;

      const socket = isTls
        ? tls.connect({ host: cleanHost, port, servername: net.isIP(cleanHost) ? undefined : cleanHost })
        : net.createConnection({ host: cleanHost, port });
      const connectTimer = setTimeout(() => {
        socket.destroy();
        fail(new Error('redis: connect timed out'));
      }, this.connectTimeoutMs);
      let settled = false;
      function settle(error?: Error) {
        clearTimeout(connectTimer);
        if (settled) return;
        settled = true;
        if (error) reject(error);
        else resolve();
      }
      const fail = (e: Error) => {
        settle(e);
        if (this.socket === socket || this.socket === null) this.reset(e);
      };

      socket.on('data', (chunk: Buffer) => this.onData(chunk));
      socket.on('error', fail);
      socket.on('close', () => fail(new Error('redis: connection closed')));
      socket.once(isTls ? 'secureConnect' : 'connect', () => {
        this.parser = new RespParser();
        const setup: Array<Promise<RespValue>> = [];
        const send = (args: Array<string | number>) => {
          setup.push(
            new Promise<RespValue>((res, rej) => {
              const timer = setTimeout(() => {
                socket.destroy();
                this.reset(new Error('redis: setup timed out'));
              }, this.connectTimeoutMs);
              this.pending.push({ resolve: res, reject: rej, timer });
              socket.write(encodeCommand(args));
            })
          );
        };
        if (password) send(username ? ['AUTH', username, password] : ['AUTH', password]);
        if (db > 0 && !Number.isNaN(db)) send(['SELECT', db]);
        Promise.all(setup).then(
          () => {
            this.socket = socket;
            settle();
          },
          (e) => {
            socket.destroy();
            fail(e instanceof Error ? e : new Error(String(e)));
          }
        );
      });
    });
  }

  private onData(chunk: Buffer): void {
    let replies: RespValue[];
    try {
      replies = this.parser.push(chunk);
    } catch (e) {
      this.reset(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    for (const reply of replies) {
      const p = this.pending.shift();
      if (!p) continue;
      clearTimeout(p.timer);
      if (reply instanceof RespError) p.reject(reply);
      else p.resolve(reply);
    }
  }

  private reset(error: Error): void {
    const socket = this.socket;
    this.socket = null;
    if (socket && !socket.destroyed) socket.destroy();
    const waiting = this.pending;
    this.pending = [];
    for (const p of waiting) {
      clearTimeout(p.timer);
      p.reject(error);
    }
  }
}
