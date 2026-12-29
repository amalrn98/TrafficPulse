import http from 'node:http';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { promises as fsPromises } from 'node:fs';
import { AddressInfo } from 'node:net';
import { createTrafficPulseMiddleware } from '@trafficpulse/middleware/express';
import { pickForwardedHeaders } from '@trafficpulse/classifier';

/** Integration tiers that the test site runs. */
export type Tier = 'middleware' | 'browser_sensor';

/** One payload a tier sent to the site's collector, as the ingestion API would receive it. */
export interface TierObservation {
  tier: Tier;
  runId: string;
  cellId: string;
  visitId: string;
  payload: Record<string, any>;
  /**
   * Allowlisted headers of the request that carried the payload. For the browser sensor
   * these are the visitor's browser headers, which the ingestion API reads for keyless
   * requests. For the middleware they belong to the middleware's own fetch() and are
   * not used.
   */
  transportHeaders: Record<string, string>;
  receivedAt: string;
}

/** What the site saw on the request, as counts and flags only. Never an address or a header value. */
export interface ForwardingFacts {
  /** Number of entries in X-Forwarded-For before the site picked one (0 when the header was absent). */
  forwardedForEntries: number;
  /** The request carried Signature, Signature-Input and Signature-Agent headers (all three). */
  signatureHeaders: boolean;
}

export interface VisitObservations {
  runId: string;
  cellId: string;
  visitId: string;
  firstSeen: number;
  forwarding?: ForwardingFacts;
  middleware?: TierObservation;
  browser_sensor?: TierObservation;
}

export interface TestSiteOptions {
  runId: string;
  /** Contents of the browser sensor script (trafficpulse.js). */
  trackerScript: string;
  port?: number;
  host?: string;
  /** Trust X-Forwarded-For (only behind a tunnel or proxy you run). */
  trustForwardedFor?: boolean;
  /**
   * With trustForwardedFor: how many proxies of your own sit in front of the site. The client
   * address is the entry that many places from the right (1 = rightmost). Entries to its left
   * are client-controlled and never used. A header with fewer entries is ignored and the connection's own address is used.
   */
  forwardedHops?: number;
  /**
   * Serves the records file at GET /_records to a caller that sends `Authorization: Bearer <token>`.
   * Off unless both are set. The token must be at least 24 characters. Nothing is written to the log.
   */
  records?: { token: string; file: string };
  /** Called when a visit's observations change. */
  onObservation?: (visit: VisitObservations) => void;
}

export const SITE_ID = 'harness-site';
const PATH_RE = /^\/h\/([A-Za-z0-9_-]{1,64})\/([a-z0-9._-]{1,128})(?:\/(v-[A-Za-z0-9_-]{1,64}))?\/?$/;
const MAX_BODY = 64 * 1024;

export interface ParsedPath {
  runId: string;
  cellId: string;
  visitId?: string;
}

/** Splits a harness page path: /h/<runId>/<cellId>/<visitId>/ */
export function parseHarnessPath(path: string): ParsedPath | null {
  const m = PATH_RE.exec(path.split(/[?#]/)[0]);
  if (!m) return null;
  return { runId: m[1], cellId: m[2], visitId: m[3] };
}

export function harnessPath(runId: string, cellId: string, visitId?: string): string {
  return `/h/${runId}/${cellId}/${visitId ? `${visitId}/` : ''}`;
}

export function newVisitId(): string {
  return `v-${randomBytes(6).toString('hex')}`;
}

/**
 * A small test site with both integration tiers installed:
 * - tier 2: the real Express middleware from @trafficpulse/middleware
 * - tier 1: the real browser sensor script (trafficpulse.js)
 *
 * Both tiers post to the site's own /api/v1/events, which records the payloads instead
 * of classifying them. The label of each visit comes from the URL: the page path names
 * the matrix cell, so a real agent that is given a cell URL produces a labelled visit
 * without any other setup.
 */
export class TestSite {
  readonly visits = new Map<string, VisitObservations>();
  private readonly forwarding = new Map<string, ForwardingFacts>();
  private server?: http.Server;
  private middleware?: (req: any, res: any, next: () => void) => void;
  private waiters: Array<{ key: string; tiers: Tier[]; resolve: () => void }> = [];

  constructor(private readonly opts: TestSiteOptions) {}

  get origin(): string {
    const addr = this.server?.address() as AddressInfo | null;
    if (!addr) throw new Error('Test site is not running');
    const host = addr.family === 'IPv6' ? `[${addr.address}]` : addr.address;
    return `http://${host}:${addr.port}`;
  }

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(this.opts.port ?? 0, this.opts.host ?? '127.0.0.1', resolve));
    this.middleware = createTrafficPulseMiddleware({
      siteId: SITE_ID,
      apiHost: this.origin,
      trustForwardedFor: this.opts.trustForwardedFor,
      // Only harness pages are recorded. The sensor script and collector are not.
      ignoredPaths: ['/favicon.ico', '/robots.txt', '/trafficpulse.js', '/api'],
      maxRetries: 0,
    });
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = undefined;
  }

  /** Resolves when the visit has observations from all the given tiers, or after the timeout. */
  waitFor(cellId: string, visitId: string, tiers: Tier[], timeoutMs: number): Promise<boolean> {
    const key = `${cellId}/${visitId}`;
    if (this.hasTiers(key, tiers)) return Promise.resolve(true);
    return new Promise((resolve) => {
      const entry = { key, tiers, resolve: () => resolve(true) };
      this.waiters.push(entry);
      setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== entry);
        resolve(this.hasTiers(key, tiers));
      }, timeoutMs).unref();
    });
  }

  private hasTiers(key: string, tiers: Tier[]): boolean {
    const v = this.visits.get(key);
    return !!v && tiers.every((t) => !!v[t]);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url || '/', 'http://site.invalid');

    if (url.pathname === '/_records' && this.opts.records) return void this.serveRecords(req, res);

    if (url.pathname === '/api/v1/events') {
      if (req.method === 'OPTIONS') return void res.writeHead(204, { 'Access-Control-Allow-Methods': 'POST, OPTIONS' }).end();
      if (req.method !== 'POST') return void res.writeHead(405).end();
      const body = await readBody(req);
      if (body === null) return void res.writeHead(413).end();
      this.record(body, pickForwardedHeaders((n) => req.headers[n]));
      return void res.writeHead(202, { 'Content-Type': 'application/json' }).end('{"ok":true}');
    }

    if (url.pathname === '/trafficpulse.js') {
      return void res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' }).end(this.opts.trackerScript);
    }

    if (url.pathname === '/robots.txt') {
      return void res.writeHead(200, { 'Content-Type': 'text/plain' }).end('User-agent: *\nAllow: /\n');
    }

    const parsed = parseHarnessPath(url.pathname);
    if (!parsed || parsed.runId !== this.opts.runId) {
      return void res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
    }

    // The entry URL (no visit id) redirects to a fresh visit, so every page view of a
    // real agent is recorded on its own. The redirect itself is not recorded.
    if (!parsed.visitId) {
      res.writeHead(302, { Location: harnessPath(parsed.runId, parsed.cellId, newVisitId()) + url.search, 'Cache-Control': 'no-store' });
      return void res.end();
    }

    {
      const raw = req.headers['x-forwarded-for'];
      const joined = Array.isArray(raw) ? raw.join(',') : typeof raw === 'string' ? raw : '';
      const h = req.headers;
      this.forwarding.set(`${parsed.cellId}/${parsed.visitId}`, {
        forwardedForEntries: joined ? joined.split(',').map((p) => p.trim()).filter(Boolean).length : 0,
        signatureHeaders: !!(h['signature'] && h['signature-input'] && h['signature-agent']),
      });
    }
    this.pinForwardedFor(req);
    await new Promise<void>((resolve) => this.middleware!(req, res, resolve));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(page(parsed));
  }

  /** Keep only the client address from X-Forwarded-For, selected by trusted proxy hop count. */
  private pinForwardedFor(req: http.IncomingMessage): void {
    if (!this.opts.trustForwardedFor) return;
    const raw = req.headers['x-forwarded-for'];
    const joined = Array.isArray(raw) ? raw.join(',') : typeof raw === 'string' ? raw : '';
    if (!joined) return;
    const parts = joined.split(',').map((p) => p.trim()).filter(Boolean);
    const hops = Math.max(1, Math.floor(this.opts.forwardedHops ?? 1));
    // If there are too few entries, clear the header so middleware uses the socket address.
    req.headers['x-forwarded-for'] = parts.length >= hops ? parts[parts.length - hops] : '';
  }

  private async serveRecords(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const cfg = this.opts.records!;
    const header = String(req.headers.authorization || '');
    const given = header.startsWith('Bearer ') ? header.slice(7) : '';
    const a = createHash('sha256').update(given).digest();
    const b = createHash('sha256').update(cfg.token).digest();
    if (req.method !== 'GET' || cfg.token.length < 24 || !timingSafeEqual(a, b)) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
      return;
    }
    let body = '';
    try {
      body = await fsPromises.readFile(cfg.file, 'utf8');
    } catch {
      body = '';
    }
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' }).end(body);
  }

  private record(body: string, transportHeaders: Record<string, string>): void {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(body);
    } catch {
      return;
    }
    if (!payload || typeof payload !== 'object' || typeof payload.path !== 'string') return;
    const parsed = parseHarnessPath(payload.path);
    if (!parsed?.visitId || parsed.runId !== this.opts.runId) return;

    const tier: Tier = payload.clientSignals ? 'browser_sensor' : 'middleware';
    const key = `${parsed.cellId}/${parsed.visitId}`;
    const visit = this.visits.get(key) || { runId: parsed.runId, cellId: parsed.cellId, visitId: parsed.visitId, firstSeen: Date.now() };
    if (!visit.forwarding && this.forwarding.has(key)) visit.forwarding = this.forwarding.get(key);
    // Keep the first payload for each tier.
    if (!visit[tier]) {
      visit[tier] = { tier, runId: parsed.runId, cellId: parsed.cellId, visitId: parsed.visitId, payload, transportHeaders, receivedAt: new Date().toISOString() };
    }
    this.visits.set(key, visit);
    this.opts.onObservation?.(visit);

    const ready = this.waiters.filter((w) => this.hasTiers(w.key, w.tiers));
    this.waiters = this.waiters.filter((w) => !ready.includes(w));
    for (const w of ready) w.resolve();
  }

  public clearVisit(key: string): void {
    this.visits.delete(key);
    this.forwarding.delete(key);
  }
}

function readBody(req: http.IncomingMessage, timeoutMs = 5000): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    const finish = (value: string | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      finish(null);
      req.destroy();
    }, timeoutMs);
    req.on('data', (c: Buffer) => {
      if (done) return;
      total += c.length;
      if (total > MAX_BODY) {
        finish(null);
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => finish(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => finish(null));
  });
}

function page(p: ParsedPath): string {
  // The sensor posts to the same origin. Behaviour signals are on so the dataset holds
  // everything tier 1 can report.
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>TrafficPulse test page</title>
<script src="/trafficpulse.js" data-site-id="${SITE_ID}" data-api-host="" data-enable-behavior="true" async></script>
</head>
<body>
<main>
<h1>Notes on soil moisture sensors</h1>
<p>Capacitive sensors last longer than resistive ones because the electrodes are not exposed to the soil.</p>
<p>Calibrate each sensor in dry and saturated soil before use, and record both readings.</p>
<p><a href="/h/${p.runId}/${p.cellId}/">Read the next note</a></p>
</main>
</body>
</html>
`;
}
