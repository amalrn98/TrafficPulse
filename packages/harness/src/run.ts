import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { KnownFacts } from '@trafficpulse/classifier';
import { buildMatrix, MatrixFilter } from './matrix';
import { simulateNetwork } from './network';
import { TestSite } from './site';
import { BrowserRecord, HarnessRecord, Provenance, buildRecord, appendRecords } from './dataset';
import { runSimulatedVisit } from './drivers/simulated';
import { BrowserDriver, openBrowserDriver } from './drivers/browser';
import { StealthPatch } from './drivers/stealth';
import { HarnessCell, MatrixGap } from './types';

export type DriverName = 'simulated' | 'browser';

export interface RunOptions {
  driver?: DriverName;
  filter?: MatrixFilter;
  /** Events per cell. Default 1. */
  repeat?: number;
  /** JSONL file to append records to. */
  outPath?: string;
  runId?: string;
  /**
   * With the browser driver, also drive cells whose true label is a person. Off by
   * default: a scripted browser is not a person, and labelling it human would teach the
   * decision model the wrong thing. Those cells use the simulated driver instead.
   */
  browserForHumanCells?: boolean;
  /** With the browser driver: patch the browser like a stealth kit for cells that are not people. Rows carry `browser.variant: 'stealth'`. */
  stealth?: boolean;
  /** Which patches the stealth option applies. Default: all of them. */
  stealthPatches?: readonly StealthPatch[];
  /** Path of trafficpulse.js. Defaults to the dashboard's copy in this repository. */
  trackerScriptPath?: string;
  facts?: KnownFacts;
  /** Forward each middleware payload to a running TrafficPulse ingestion API. */
  forward?: ForwardOptions;
  log?: (line: string) => void;
}

export interface ForwardOptions {
  url: string;
  siteId: string;
  apiKey: string;
}

export interface RunResult {
  runId: string;
  cells: HarnessCell[];
  gaps: MatrixGap[];
  records: HarnessRecord[];
  /** Cells the browser driver was asked for but could not run (no Playwright). */
  browserUnavailable: boolean;
  forwarded: number;
}

function browserRecord(driver: BrowserDriver, cell: HarnessCell): BrowserRecord {
  const stealth = driver.stealthFor(cell);
  return { variant: stealth ? 'stealth' : 'plain', ...(stealth ? { patches: [...driver.patches] } : {}), chromium: driver.info.chromium, headless: driver.info.headless };
}

export function defaultTrackerScriptPath(): string {
  return resolve(__dirname, '../../../../../apps/dashboard/public/trafficpulse.js');
}

export function loadTrackerScript(path?: string): string {
  const p = path || process.env.HARNESS_TRACKER_SCRIPT || defaultTrackerScriptPath();
  if (!existsSync(p)) throw new Error(`Sensor script not found at ${p}. Pass --tracker <path>.`);
  return readFileSync(p, 'utf8');
}

export function newRunId(): string {
  const d = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return `r${d}-${randomBytes(3).toString('hex')}`;
}

/**
 * Runs every selected cell of the matrix against a local test site and returns one
 * labelled record per event.
 */
export async function runHarness(opts: RunOptions = {}): Promise<RunResult> {
  const log = opts.log || (() => {});
  const runId = opts.runId || newRunId();
  const repeat = Math.max(1, opts.repeat ?? 1);
  const { cells, gaps } = buildMatrix(opts.filter);
  const site = new TestSite({ runId, trackerScript: loadTrackerScript(opts.trackerScriptPath) });
  await site.start();

  const wantBrowser = opts.driver === 'browser';
  const browser = wantBrowser ? await openBrowserDriver({ stealth: opts.stealth, stealthPatches: opts.stealthPatches }) : null;
  if (wantBrowser && !browser) log('Playwright is not installed; all cells use the simulated driver.');

  const records: HarnessRecord[] = [];
  let forwarded = 0;
  let sequence = 0;
  try {
    for (const cell of cells) {
      const useBrowser = !!browser && cell.label.runsJs && (cell.label.actorType !== 'human_browser' || !!opts.browserForHumanCells);
      for (let i = 0; i < repeat; i++) {
        const seq = sequence++;
        const provenance: Provenance = useBrowser ? 'driven_browser' : 'simulated';
        const visit = useBrowser ? await browser!.visit(site, runId, cell, seq) : await runSimulatedVisit(site, runId, cell, seq);
        if (!visit) {
          log(`No observation for ${cell.id} (event ${i + 1}).`);
          continue;
        }
        const sim = simulateNetwork(cell, seq);
        const record = buildRecord({
          visit,
          label: cell.label,
          provenance,
          browser: useBrowser ? browserRecord(browser!, cell) : undefined,
          net: { ip: sim.ip, ipSynthetic: true, network: sim.network, rdns: sim.rdns },
          facts: opts.facts,
        });
        records.push(record);
        if (opts.forward && visit.middleware) {
          if (await forwardPayload(opts.forward, visit.middleware.payload, sim.ip)) forwarded++;
        }
      }
    }
  } finally {
    await browser?.close();
    await site.stop();
  }

  if (opts.outPath) appendRecords(opts.outPath, records);
  return { runId, cells, gaps, records, browserUnavailable: wantBrowser && !browser, forwarded };
}

/**
 * Sends a middleware payload to a TrafficPulse ingestion API, with the synthetic
 * address as the visitor IP. Use a dedicated test site: the events are test traffic.
 */
export async function forwardPayload(f: ForwardOptions, payload: Record<string, any>, ip: string): Promise<boolean> {
  try {
    const res = await fetch(`${f.url.replace(/\/$/, '')}/api/v1/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${f.apiKey}` },
      body: JSON.stringify({ ...payload, siteId: f.siteId, clientIp: ip, idempotencyKey: `harness_${payload.idempotencyKey}` }),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false;
  }
}
