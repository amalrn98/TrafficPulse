import { TrafficClassifier } from '@trafficpulse/classifier';
import { AsnDatabase, RdnsVerifier, WebBotAuthVerifier, describeNetwork } from '@trafficpulse/classifier/server';
import { getDefaultKnownFacts, readHeader } from '@trafficpulse/classifier';
import { buildMatrix, MatrixFilter } from './matrix';
import { TestSite, VisitObservations, harnessPath } from './site';
import { HarnessRecord, appendRecords, buildRecord } from './dataset';
import { ForwardOptions, loadTrackerScript, newRunId } from './run';
import { HarnessCell } from './types';

export interface ServeOptions {
  port: number;
  host?: string;
  runId?: string;
  outPath: string;
  /** Public base URL the agents will use (a tunnel or a test domain). */
  publicUrl?: string;
  /** Trust X-Forwarded-For. Only behind a proxy or tunnel you control. */
  trustForwardedFor?: boolean;
  /** Proxies of your own in front of the site (see TestSiteOptions.forwardedHops). */
  forwardedHops?: number;
  /** Bearer token for GET /_records, which returns the records file. Off when not set. */
  recordsToken?: string;
  /** iptoasn.com table for network type. Without it, network type is unknown. */
  asnDbPath?: string;
  /** Check reverse DNS for declared crawlers. Default true. */
  rdns?: boolean;
  /** Check Web Bot Auth signatures on the visitor's request. Default true. */
  webBotAuth?: boolean;
  /** How long to wait for the sensor after the page request. Default 10 s. */
  settleMs?: number;
  filter?: MatrixFilter;
  trackerScriptPath?: string;
  log?: (line: string) => void;
  onRecord?: (record: HarnessRecord) => void;
  /** Also send each visit's payloads to a TrafficPulse dashboard, so its full pipeline sees real agents. */
  forward?: ForwardOptions;
  fetchImpl?: typeof fetch;
}

/**
 * Sends one visit to a TrafficPulse ingestion API as a server integration (API key). The
 * middleware payload goes as it is (visitor IP and headers included). The sensor payload
 * goes with the visitor IP from the middleware and the headers of the browser's own beacon
 * request, so the dashboard sees the same visitor. Both arrive as integration tier 2, because
 * the forwarder holds the key. The path keeps the run, cell and visit id, which joins
 * dashboard events back to the cell labels.
 */
export async function forwardVisit(f: ForwardOptions, visit: VisitObservations, fetchImpl: typeof fetch = fetch, retry: { attempts: number; delayMs: number } = { attempts: 8, delayMs: 15_000 }): Promise<{ sent: number; failed: number }> {
  const out = { sent: 0, failed: 0 };
  const url = `${f.url.replace(/\/$/, '')}/api/v1/events`;
  const ip = visit.middleware?.payload.clientIp as string | undefined;
  const bodies: Record<string, unknown>[] = [];
  if (visit.middleware) bodies.push({ ...visit.middleware.payload, siteId: f.siteId });
  if (visit.browser_sensor) {
    const p = visit.browser_sensor.payload;
    bodies.push({
      ...p,
      siteId: f.siteId,
      ...(ip ? { clientIp: ip } : {}),
      visitorHeaders: visit.browser_sensor.transportHeaders,
      idempotencyKey: `${visit.visitId}_sensor`.slice(0, 128),
    });
  }
  // A free hosting plan puts an idle dashboard to sleep, and waking it takes about a minute, so
  // network errors and 5xx answers are retried (8 tries 15 s apart by default). A 4xx is final.
  for (const body of bodies) {
    let ok = false;
    for (let attempt = 1; attempt <= Math.max(1, retry.attempts) && !ok; attempt++) {
      let final = false;
      try {
        const res = await fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${f.apiKey}` },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(20_000),
        });
        ok = res.ok;
        final = res.status >= 400 && res.status < 500 && res.status !== 429;
      } catch {
        ok = false;
      }
      if (ok || final) break;
      if (attempt < retry.attempts) await new Promise((r) => setTimeout(r, retry.delayMs));
    }
    if (ok) out.sent++;
    else out.failed++;
  }
  return out;
}

/**
 * Runs the test site for real agents. Give an agent a cell's URL (for example, ask a
 * ChatGPT agent to open it, or point a crawler at it). Its visit is recorded with the
 * cell's label and provenance `real_agent`. Real IP addresses are used for the lookups
 * and then dropped: records keep the network facts, never the address.
 */
export async function serveForAgents(opts: ServeOptions): Promise<{ site: TestSite; runId: string; urls: Array<{ cell: HarnessCell; url: string }>; stop: () => Promise<void> }> {
  const log = opts.log || (() => {});
  const runId = opts.runId || newRunId();
  const { cells } = buildMatrix(opts.filter);
  const byId = new Map(cells.map((c) => [c.id, c]));
  const asnDb = opts.asnDbPath ? AsnDatabase.loadFile(opts.asnDbPath) : null;
  if (opts.asnDbPath && !asnDb) log(`Could not read the ASN table at ${opts.asnDbPath}; network type will be unknown.`);
  if (asnDb) log(`ASN table loaded: ${asnDb.size} ranges.${asnDb.size === 0 ? ' It is empty; network type will be unknown.' : ''}`);
  const verifier = opts.rdns === false ? null : new RdnsVerifier();
  const wba = opts.webBotAuth === false ? null : new WebBotAuthVerifier();
  const settleMs = opts.settleMs ?? 10_000;
  const timers = new Map<string, NodeJS.Timeout>();
  const done = new Set<string>();

  const finalize = async (visit: VisitObservations) => {
    const key = `${visit.cellId}/${visit.visitId}`;
    if (done.has(key)) return;
    done.add(key);
    clearTimeout(timers.get(key));
    timers.delete(key);
    const cell = byId.get(visit.cellId);
    if (!cell) return;

    const ip = visit.middleware?.payload.clientIp as string | undefined;
    const network = describeNetwork(ip, asnDb);
    let rdns;
    if (verifier && ip && visit.middleware) {
      const first = TrafficClassifier.classify({ userAgent: visit.middleware.payload.userAgent || '', ip });
      if (first.botIdentifier) {
        const r = await verifier.verify(ip, first.botIdentifier);
        rdns = { status: r.status, hostname: r.hostname, reason: r.reason };
      }
    }
    // Signed requests: the same check as the ingestion route, at the time the request was made, on the visitor's headers only.
    let signature;
    const vh = visit.middleware?.payload.visitorHeaders as Record<string, string> | undefined;
    if (wba && vh && (readHeader(vh, 'signature') || readHeader(vh, 'signature-input'))) {
      signature = await wba.verify({ headers: vh, authority: readHeader(vh, 'host') || undefined, method: visit.middleware!.payload.method, path: visit.middleware!.payload.path, atMs: Date.parse(String(visit.middleware!.payload.timestamp || '')) || Date.parse(visit.middleware!.receivedAt) || Date.now(), eventId: String(visit.middleware!.payload.idempotencyKey || '') || undefined }, getDefaultKnownFacts());
    }
    const record = buildRecord({
      visit,
      label: cell.label,
      provenance: 'real_agent',
      net: { ip, ipSynthetic: false, network: { networkType: network.networkType, asn: network.asn, org: network.org, basis: network.basis }, rdns, signature },
    });
    appendRecords(opts.outPath, [record]);
    opts.onRecord?.(record);
    if (opts.forward) {
      const r = await forwardVisit(opts.forward, visit, opts.fetchImpl);
      if (r.failed) log(`Forwarding ${visit.cellId} ${visit.visitId} to the dashboard: ${r.failed} of ${r.sent + r.failed} payloads failed.`);
    }
    log(`Recorded ${visit.cellId} ${visit.visitId}: ${record.predictions.combined?.actorType || record.predictions.middleware?.actorType || record.predictions.browser_sensor?.actorType}`);
    site.clearVisit(key);
  };

  const inFlight = new Set<Promise<void>>();
  const scheduleFinalize = (visit: Parameters<typeof finalize>[0]) => {
    const p = finalize(visit)
      .catch((err) => {
        log(`Error recording ${visit.cellId} ${visit.visitId}: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        inFlight.delete(p);
      });
    inFlight.add(p);
  };

  const site = new TestSite({
    runId,
    trackerScript: loadTrackerScript(opts.trackerScriptPath),
    port: opts.port,
    host: opts.host,
    trustForwardedFor: opts.trustForwardedFor,
    forwardedHops: opts.forwardedHops,
    records: opts.recordsToken ? { token: opts.recordsToken, file: opts.outPath } : undefined,
    onObservation: (visit) => {
      const key = `${visit.cellId}/${visit.visitId}`;
      if (done.has(key)) return;
      if (visit.middleware && visit.browser_sensor) {
        scheduleFinalize(visit);
      } else if (!timers.has(key)) {
        // Wait for the other tier. Clients without JavaScript never send the sensor beacon.
        timers.set(key, setTimeout(() => scheduleFinalize(site.visits.get(key) || visit), settleMs));
      }
    },
  });
  await site.start();

  const base = (opts.publicUrl || site.origin).replace(/\/$/, '');
  const urls = cells.map((cell) => ({ cell, url: base + harnessPath(runId, cell.id) }));

  return {
    site,
    runId,
    urls,
    stop: async () => {
      for (const [key, t] of timers) {
        clearTimeout(t);
        const v = site.visits.get(key);
        if (v) scheduleFinalize(v);
      }
      timers.clear();
      await Promise.allSettled([...inFlight]);
      await site.stop();
    },
  };
}
