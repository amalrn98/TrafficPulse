#!/usr/bin/env node
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { buildMatrix, MatrixFilter } from './matrix';
import { runHarness, newRunId, DriverName } from './run';
import { serveForAgents } from './serve';
import { readRecords } from './dataset';
import { renderMarkdown, summarize } from './report';
import { pilotRows, writePilotRows } from './pilot';
import { inspectRecords } from './inspect';
import { renderTierAccuracy, tierAccuracy } from './tier-accuracy';
import { renderLinksHtml } from './real-runs';
import { runSessions } from './sessions';
import { renderSessionComparison, renderSessionsMarkdown } from './sessions-report';
import { TrafficMode } from './types';
import { STEALTH_PATCH_NAMES, StealthPatch } from './drivers/stealth';

const USAGE = `Usage: trafficpulse-harness <command> [options]

Commands:
  matrix                 List the matrix cells and gaps.
  run                    Run the matrix against a local test site and write labeled events.
  report <dataset>       Write a coverage report for a JSONL dataset.
  serve                  Run the test site for real agents and record their visits.
  pilot-export <dataset...>  Write the feature table the decision-model pilot trains and tests on.
  sessions               Run multi-page visits (assumed patterns, then the control) and report session judgment.
  inspect <dataset> [--skip-visit id,id]   Print each record's label, predictions, evidence, sensor fields and check flags.
  accuracy <dataset...> [--out file.md] [--json file.json]   Accuracy per integration tier, by provenance and true class.

Filters (matrix, run, serve):
  --vendor a,b           Only these vendors (openai, anthropic, ..., none for controls)
  --mode a,b             Only these modes (training_crawl, search_index, user_fetch, browser_agent,
                         app_link_click, search_crawl, human_visit, script)
  --platform a,b         Only these platforms (android, ios, windows, macos, linux, server)

run:
  --driver simulated|browser   Default simulated. browser needs Playwright.
  --repeat N                   Events per cell (default 1)
  --out <file.jsonl>           Default data/harness/<runId>.jsonl
  --report <file.md>           Also write a coverage report
  --browser-human-cells        Drive human-labeled cells with the browser too
  --stealth-patches a,b        With --browser-stealth: only these patches (default all: webdriver, chrome_object, plugins, languages, window_metrics, webgl_renderer, client_hints, native_tostring)
  --browser-stealth            With --driver browser: patch the browser like a stealth kit (cells that are not people). Rows are marked browser.variant stealth
  --forward-url <url> --forward-site-id <id> --forward-api-key <key>
                               Also send each middleware payload to a TrafficPulse server
sessions:
  --sessions N                 Sessions per cell (default 3)
  --out <file.jsonl>           Default data/harness/<runId>-sessions.jsonl (the control goes to <runId>-sessions-control.jsonl)
  --report <file.md>           Write the report (assumed patterns, control, and the comparison)
pilot-export:
  --out <file.jsonl>           Default data/pilot/rows.jsonl

serve:
  --links <file.html>          Where to write the grouped links (default data/harness/<runId>-links.html)
  --no-web-bot-auth            Do not check Web Bot Auth signatures
  --port N --host H            Default 8787 on 127.0.0.1
  --public-url <url>           Base URL agents will use (tunnel or test domain)
  --trust-forwarded-for        Read the client IP from X-Forwarded-For (behind your own proxy)
  --forwarded-hops N           With --trust-forwarded-for: proxies of your own in front of the site (default 1: the rightmost entry; with fewer entries the connection's own address is used)
  --records-endpoint           Serve the records file at GET /_records to a caller that sends the token in HARNESS_RECORDS_TOKEN as a bearer token (at least 24 characters). Off by default
  --asn-db <file>              iptoasn.com table for network type
  --no-rdns                    Skip reverse-DNS checks
  --out <file.jsonl>           Default data/harness/<runId>-real.jsonl
  --forward-url <url> --forward-site-id <id>
                               Also send each visit (middleware and sensor payloads) to a TrafficPulse dashboard, with the
                               API key in HARNESS_FORWARD_API_KEY. The dashboard records both as integration tier 2
`;

function parseArgs(argv: string[]): { cmd: string; positional: string[]; flags: Record<string, string | boolean> } {
  const [cmd = '', ...rest] = argv;
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith('--')) {
      const name = a.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[name] = next;
        i++;
      } else {
        flags[name] = true;
      }
    } else {
      positional.push(a);
    }
  }
  return { cmd, positional, flags };
}

function list(v: string | boolean | undefined): string[] | undefined {
  return typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
}

function filterFrom(flags: Record<string, string | boolean>): MatrixFilter {
  return { vendors: list(flags.vendor), modes: list(flags.mode) as TrafficMode[] | undefined, platforms: list(flags.platform) };
}

function str(v: string | boolean | undefined): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function writeText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

async function main(): Promise<number> {
  const { cmd, positional, flags } = parseArgs(process.argv.slice(2));
  const log = (line: string) => process.stderr.write(line + '\n');

  switch (cmd) {
    case 'matrix': {
      const { cells, gaps } = buildMatrix(filterFrom(flags));
      for (const c of cells) process.stdout.write(`${c.id}\t${c.label.actorType}\t${c.label.basis}\n`);
      log(`${cells.length} cells, ${gaps.length} gaps`);
      for (const g of gaps) log(`gap: ${g.vendor} ${g.mode}: ${g.reason}`);
      return 0;
    }
    case 'run': {
      if (flags['browser-stealth'] === true && str(flags.driver) !== 'browser') {
        log('--browser-stealth needs --driver browser.');
        return 2;
      }
      let stealthPatches: StealthPatch[] | undefined;
      if (str(flags['stealth-patches'])) {
        stealthPatches = str(flags['stealth-patches'])!.split(',').map((x) => x.trim()) as StealthPatch[];
        const bad = stealthPatches.filter((n) => !(STEALTH_PATCH_NAMES as readonly string[]).includes(n));
        if (flags['browser-stealth'] !== true || bad.length) {
          log(bad.length ? `Unknown stealth patch: ${bad.join(', ')}` : '--stealth-patches needs --browser-stealth.');
          return 2;
        }
      }
      const runId = newRunId();
      const out = resolve(str(flags.out) || `data/harness/${runId}.jsonl`);
      const forward =
        str(flags['forward-url']) && str(flags['forward-site-id']) && str(flags['forward-api-key'])
          ? { url: str(flags['forward-url'])!, siteId: str(flags['forward-site-id'])!, apiKey: str(flags['forward-api-key'])! }
          : undefined;
      const repeatStr = str(flags.repeat);
      const repeat = repeatStr !== undefined ? Number(repeatStr) : 1;
      if (!Number.isInteger(repeat) || repeat < 1 || repeat > 1000) {
        log('--repeat must be a whole number from 1 to 1000.');
        return 2;
      }
      const result = await runHarness({
        runId,
        driver: (str(flags.driver) as DriverName) || 'simulated',
        filter: filterFrom(flags),
        repeat,
        outPath: out,
        browserForHumanCells: flags['browser-human-cells'] === true,
        stealth: flags['browser-stealth'] === true,
        stealthPatches,
        trackerScriptPath: str(flags.tracker),
        forward,
        log,
      });
      log(`Run ${result.runId}: ${result.records.length} events from ${result.cells.length} cells written to ${out}`);
      if (forward) log(`Forwarded ${result.forwarded} middleware payloads to ${forward.url}`);
      const report = str(flags.report);
      if (report) {
        writeText(resolve(report), renderMarkdown(summarize(result.records, result.gaps), `Agent test harness report (${result.runId})`));
        log(`Report written to ${resolve(report)}`);
      }
      return 0;
    }
    case 'report': {
      const file = positional[0];
      if (!file) {
        log(USAGE);
        return 2;
      }
      const records = readRecords(resolve(file));
      const { gaps } = buildMatrix();
      const md = renderMarkdown(summarize(records, gaps));
      const out = str(flags.out);
      if (out) writeText(resolve(out), md);
      else process.stdout.write(md + '\n');
      return 0;
    }
    case 'accuracy': {
      if (!positional.length) {
        log(USAGE);
        return 2;
      }
      const records = positional.flatMap((f) => readRecords(resolve(f)));
      const rep = tierAccuracy(records);
      const json = str(flags.json);
      if (json) writeText(resolve(json), JSON.stringify(rep, null, 2) + '\n');
      const md = renderTierAccuracy(rep);
      const out = str(flags.out);
      if (out) writeText(resolve(out), md);
      else process.stdout.write(md + '\n');
      return 0;
    }
    case 'pilot-export': {
      if (!positional.length) {
        log(USAGE);
        return 2;
      }
      const rows = positional.flatMap((f) => readRecords(resolve(f)).flatMap((r) => pilotRows(r)));
      const out = resolve(str(flags.out) || 'data/pilot/rows.jsonl');
      writePilotRows(out, rows);
      log(`Wrote ${rows.length} rows from ${positional.length} dataset file(s) to ${out}`);
      return 0;
    }
    case 'sessions': {
      const runId = newRunId();
      const out = resolve(str(flags.out) || `data/harness/${runId}-sessions.jsonl`);
      const controlOut = out.replace(/\.jsonl$/, '') + '-control.jsonl';
      const sessionsStr = str(flags.sessions);
      const sessionsPerCell = sessionsStr !== undefined ? Number(sessionsStr) : 3;
      if (!Number.isInteger(sessionsPerCell) || sessionsPerCell < 1 || sessionsPerCell > 1000) {
        log('--sessions must be a whole number from 1 to 1000.');
        return 2;
      }
      const common = { filter: filterFrom(flags), sessionsPerCell, trackerScriptPath: str(flags.tracker), log };
      const assumed = await runSessions({ ...common, runId, outPath: out });
      const control = await runSessions({ ...common, runId, control: true, outPath: controlOut });
      log(`Run ${runId}: ${assumed.records.length} sessions written to ${out}, ${control.records.length} control sessions to ${controlOut}`);
      const md = [renderSessionsMarkdown(assumed.records, 'Session judgment: assumed patterns'), renderSessionsMarkdown(control.records, 'Session judgment: control'), renderSessionComparison(assumed.records, control.records)].join('\n\n');
      const report = str(flags.report);
      if (report) {
        writeText(resolve(report), md);
        log(`Report written to ${resolve(report)}`);
      } else process.stdout.write(md + '\n');
      return 0;
    }
    case 'inspect': {
      if (!positional.length) {
        log(USAGE);
        return 2;
      }
      const skip = new Set((str(flags['skip-visit']) || '').split(',').filter(Boolean));
      const records = readRecords(resolve(positional[0])).filter((r) => !skip.has(r.visitId));
      process.stdout.write(inspectRecords(records) + '\n');
      return 0;
    }
    case 'serve': {
      const hopsFlag = str(flags['forwarded-hops']);
      if (hopsFlag !== undefined && !/^[1-9]\d{0,2}$/.test(hopsFlag)) {
        log('--forwarded-hops must be a whole number of at least 1.');
        return 2;
      }
      const portStr = str(flags.port);
      const port = portStr !== undefined ? Number(portStr) : 8787;
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        log('--port must be a whole number from 0 to 65535.');
        return 2;
      }
      if (flags['records-endpoint'] === true && (process.env.HARNESS_RECORDS_TOKEN || '').length < 24) {
        log('--records-endpoint needs the HARNESS_RECORDS_TOKEN environment variable, at least 24 characters.');
        return 2;
      }
      const runId = str(flags['run-id']) || newRunId();
      const out = resolve(str(flags.out) || `data/harness/${runId}-real.jsonl`);
      let forward;
      if (str(flags['forward-url'])) {
        const apiKey = process.env.HARNESS_FORWARD_API_KEY || '';
        if (!str(flags['forward-site-id']) || !apiKey) {
          log('--forward-url needs --forward-site-id and the HARNESS_FORWARD_API_KEY environment variable.');
          return 2;
        }
        forward = { url: str(flags['forward-url'])!, siteId: str(flags['forward-site-id'])!, apiKey };
      }
      const server = await serveForAgents({
        forward,
        port,
        host: str(flags.host),
        runId,
        outPath: out,
        publicUrl: str(flags['public-url']),
        trustForwardedFor: flags['trust-forwarded-for'] === true,
        forwardedHops: hopsFlag ? Number(hopsFlag) : undefined,
        recordsToken: flags['records-endpoint'] === true ? process.env.HARNESS_RECORDS_TOKEN : undefined,
        asnDbPath: str(flags['asn-db']),
        rdns: flags['no-rdns'] !== true,
        webBotAuth: flags['no-web-bot-auth'] !== true,
        filter: filterFrom(flags),
        trackerScriptPath: str(flags.tracker),
        log,
      });
      const linksPath = resolve(str(flags.links) || `data/harness/${runId}-links.html`);
      writeText(linksPath, renderLinksHtml(runId, server.urls));
      log(`Test site for run ${server.runId} at ${server.site.origin}. Records go to ${out}.`);
      log(`The links for each real-agent run are in ${linksPath} (a local file, not served). Keep it private.`);
      log('Every cell URL is listed below. Give each agent the URL of the cell it belongs to:');
      for (const u of server.urls) process.stdout.write(`${u.cell.id}\t${u.url}\n`);
      await new Promise<void>((resolveStop) => {
        process.once('SIGINT', resolveStop);
        process.once('SIGTERM', resolveStop);
      });
      await server.stop();
      return 0;
    }
    default:
      log(USAGE);
      return cmd ? 2 : 0;
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
);
