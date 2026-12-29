import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AI_VENDORS, matchIpToCidrs, VERIFIED_NETWORKS } from '@trafficpulse/classifier';
import { buildMatrix } from '../src/matrix';
import { VENDORS } from '../src/vendors';
import { AI_MODES, CLIENT_PLATFORMS } from '../src/types';
import { addressInVendorRange, simulateNetwork } from '../src/network';
import { harnessPath, parseHarnessPath, TestSite } from '../src/site';
import { loadTrackerScript, runHarness } from '../src/run';
import { readRecords } from '../src/dataset';
import { renderMarkdown, summarize } from '../src/report';
import { serveForAgents } from '../src/serve';
import { rawGet } from '../src/requests';
import { pilotGroup, pilotRows } from '../src/pilot';
import { RUN_GROUPS, renderLinksHtml, runGroupsFor } from '../src/real-runs';
import { inspectRecords, recordFlags } from '../src/inspect';
import { planSession, patternFor, runSessions, seededRandom } from '../src/sessions';
import { renderSessionsMarkdown, summarizeSessions } from '../src/sessions-report';

test('matrix: every vendor has a cell or a gap for each of the five AI modes', () => {
  const { cells, gaps } = buildMatrix();
  for (const v of VENDORS) {
    for (const mode of AI_MODES) {
      const hasCell = cells.some((c) => c.label.vendor === v.id && c.label.mode === mode);
      const hasGap = gaps.some((g) => g.vendor === v.id && g.mode === mode);
      assert.ok(hasCell !== hasGap, `${v.id} ${mode}: expected exactly one of cell or gap`);
    }
  }
});

test('matrix: agrees with the classifier vendor registry', () => {
  const { cells } = buildMatrix();
  for (const v of VENDORS) {
    const reg = AI_VENDORS.find((r) => r.id === v.id);
    assert.ok(reg, `${v.id} is in the vendor registry`);
    assert.strictEqual(reg!.actorFamily, v.family, v.id);
    // The harness only produces traffic for modes the registry lists for the vendor
    for (const mode of AI_MODES) {
      if (!cells.some((c) => c.label.vendor === v.id && c.label.mode === mode)) continue;
      const listed = mode === 'app_link_click' ? !!reg!.app : reg!.agents.some((a) => a.mode === mode);
      assert.ok(listed, `${v.id} ${mode} has harness cells but no registry entry`);
    }
    const click = v.modes.app_link_click;
    if (click?.referralSource) assert.strictEqual(reg!.app?.source, click.referralSource, v.id);
  }
});

test('matrix: ids are unique and URL-safe, labels follow the mode', () => {
  const { cells } = buildMatrix();
  assert.strictEqual(new Set(cells.map((c) => c.id)).size, cells.length);
  const expected: Record<string, string> = {
    training_crawl: 'ai_crawler',
    search_index: 'ai_agent',
    user_fetch: 'ai_agent',
    browser_agent: 'ai_agent',
    app_link_click: 'human_browser',
    search_crawl: 'search_crawler',
    human_visit: 'human_browser',
    script: 'automation_tool',
  };
  for (const c of cells) {
    assert.match(c.id, /^[a-z0-9._-]+$/);
    assert.strictEqual(c.label.actorType, expected[c.label.mode], c.id);
    assert.strictEqual(c.label.runsJs, c.label.platform !== 'server', c.id);
    if (c.label.mode === 'app_link_click') assert.strictEqual(c.label.referralType, 'ai_answer');
  }
});

test('matrix: link clicks and human visits cover all five client platforms', () => {
  const { cells } = buildMatrix();
  for (const mode of ['app_link_click', 'human_visit'] as const) {
    const platforms = new Set(cells.filter((c) => c.label.mode === mode).map((c) => c.label.platform));
    for (const p of CLIENT_PLATFORMS) assert.ok(platforms.has(p), `${mode} on ${p}`);
  }
  // In-app variants exist for both mobile platforms
  assert.ok(cells.some((c) => c.label.inApp?.linkOpen === 'android_webview'));
  assert.ok(cells.some((c) => c.label.inApp?.linkOpen === 'ios_webview'));
});

test('matrix: filters select vendors, modes and platforms', () => {
  const { cells, gaps } = buildMatrix({ vendors: ['openai'], modes: ['app_link_click'], platforms: ['android'] });
  assert.ok(cells.length >= 2);
  assert.ok(cells.every((c) => c.label.vendor === 'openai' && c.label.mode === 'app_link_click' && c.label.platform === 'android'));
  assert.strictEqual(gaps.length, 0);
});

test('network: vendor addresses fall inside the vendor ranges; others use documentation blocks', () => {
  for (const family of ['OpenAI', 'Anthropic', 'Google', 'Microsoft', 'Perplexity']) {
    const ip = addressInVendorRange(family, 7);
    assert.ok(ip, family);
    const cidrs = Object.values(VERIFIED_NETWORKS).filter((n) => n.actorFamily === family).flatMap((n) => n.cidrs);
    assert.ok(matchIpToCidrs(ip!, cidrs).matches, `${family} ${ip}`);
  }
  const { cells } = buildMatrix();
  const dc = simulateNetwork(cells.find((c) => c.ipSource === 'datacenter')!, 3);
  assert.ok(dc.ip.startsWith('203.0.113.'));
  assert.strictEqual(dc.network.networkType, 'datacenter');
  const home = simulateNetwork(cells.find((c) => c.ipSource === 'residential')!, 3);
  assert.ok(home.ip.startsWith('198.51.100.'));
});

test('site: paths name the run, cell and visit', () => {
  assert.deepStrictEqual(parseHarnessPath('/h/run1/openai.user_fetch.server/v-abc123/'), { runId: 'run1', cellId: 'openai.user_fetch.server', visitId: 'v-abc123' });
  assert.deepStrictEqual(parseHarnessPath('/h/run1/openai.user_fetch.server/?x=1'), { runId: 'run1', cellId: 'openai.user_fetch.server', visitId: undefined });
  assert.strictEqual(parseHarnessPath('/h/run1/../etc/'), null);
  assert.strictEqual(parseHarnessPath('/other'), null);
  assert.strictEqual(harnessPath('r', 'c.d', 'v-1'), '/h/r/c.d/v-1/');
});

test('site: the entry URL redirects to a fresh visit and is not recorded', async () => {
  const site = new TestSite({ runId: 'runx', trackerScript: '/* sensor */' });
  await site.start();
  try {
    const res = await fetch(`${site.origin}/h/runx/human.human_visit.linux.direct/`, { redirect: 'manual' });
    assert.strictEqual(res.status, 302);
    assert.match(res.headers.get('location') || '', /^\/h\/runx\/human\.human_visit\.linux\.direct\/v-[0-9a-f]+\/$/);
    const other = await fetch(`${site.origin}/h/another-run/x/v-1/`);
    assert.strictEqual(other.status, 404);
    assert.strictEqual(site.visits.size, 0);
  } finally {
    await site.stop();
  }
});

test('run: simulated driver records each tier and classifies every view', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-harness-'));
  const out = join(dir, 'events.jsonl');
  try {
    const result = await runHarness({
      filter: { vendors: ['openai', 'none'], modes: ['training_crawl', 'app_link_click', 'script'] },
      outPath: out,
      runId: 'testrun',
    });
    const records = readRecords(out);
    assert.strictEqual(records.length, result.records.length);
    assert.ok(records.length >= 5);

    const gptbot = records.find((r) => r.cellId === 'openai.training_crawl.server')!;
    assert.strictEqual(gptbot.provenance, 'simulated');
    assert.ok(gptbot.tiers.middleware, 'middleware saw the crawler');
    assert.strictEqual(gptbot.tiers.browser_sensor, null, 'no JS, so no sensor');
    assert.strictEqual(gptbot.predictions.middleware?.actorType, 'ai_crawler');
    assert.strictEqual(gptbot.predictions.middleware?.verificationStatus, 'verified');
    assert.strictEqual(gptbot.network.ipSynthetic, true);
    assert.strictEqual(gptbot.tiers.middleware!.payload.clientIp, undefined, 'raw transport IP is not stored');

    const click = records.find((r) => r.cellId === 'openai.app_link_click.windows')!;
    assert.ok(click.tiers.middleware && click.tiers.browser_sensor);
    assert.strictEqual(click.tiers.middleware!.payload.utmSource, 'chatgpt.com');
    assert.strictEqual(click.predictions.combined?.actorType, 'human_browser');
    assert.strictEqual(click.predictions.middleware?.referralType, 'ai_answer');
    assert.strictEqual(click.predictions.middleware?.referralSource, 'chatgpt');
    // The beacon's own browser headers are kept for the sensor view
    assert.ok(click.tiers.browser_sensor!.transportHeaders?.['sec-ch-ua']);

    const curl = records.find((r) => r.cellId === 'script.script.server.curl')!;
    assert.strictEqual(curl.predictions.middleware?.actorType, 'automation_tool');

    const md = renderMarkdown(summarize(records, result.gaps));
    assert.match(md, /## By mode/);
    assert.match(md, /No `real_agent` events/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('report: per-mode counts and referral accuracy', async () => {
  const result = await runHarness({ filter: { vendors: ['none'], modes: ['human_visit'], platforms: ['ios'] }, runId: 'rep' });
  const s = summarize(result.records);
  assert.strictEqual(s.events, 6);
  const m = s.modes.find((x) => x.mode === 'human_visit')!;
  assert.strictEqual(m.views.middleware.seen, 6);
  assert.strictEqual(m.views.browser_sensor.seen, 6);
  assert.strictEqual(m.referralExpected, 6);
  assert.strictEqual(m.referralCorrect, 6);
});

test('report: client environment by how the link opened', async () => {
  const result = await runHarness({ filter: { vendors: ['openai'], modes: ['app_link_click'], platforms: ['android', 'ios'] }, runId: 'env' });
  const s = summarize(result.records);
  const wv = s.clientEnv.find((e) => e.linkOpen === 'android_webview')!;
  assert.ok(wv.events > 0);
  assert.strictEqual(wv.platformCorrect, wv.events);
  assert.strictEqual(wv.webviewCorrect, wv.events);
  assert.strictEqual(wv.appNamed, wv.appExpected, 'Android WebView names the app from X-Requested-With');
  const ios = s.clientEnv.find((e) => e.linkOpen === 'ios_webview')!;
  assert.strictEqual(ios.webviewCorrect, ios.events);
  const click = result.records.find((r) => r.label.inApp?.linkOpen === 'android_webview')!;
  assert.strictEqual(click.predictions.middleware?.client?.app, 'ChatGPT');
  assert.match(renderMarkdown(s), /## Client environment/);
});

test('serve: real-agent visits are labeled from the URL and never store the address', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-harness-'));
  const out = join(dir, 'real.jsonl');
  const server = await serveForAgents({ port: 0, runId: 'realrun', outPath: out, rdns: false, settleMs: 200, filter: { vendors: ['openai'] } });
  try {
    const target = server.urls.find((u) => u.cell.id === 'openai.user_fetch.server')!;
    assert.ok(target.url.endsWith('/h/realrun/openai.user_fetch.server/'));
    // A crawler-style client: follows the redirect, runs no JavaScript.
    const res = await fetch(target.url, { headers: { 'user-agent': 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot' } });
    assert.strictEqual(res.status, 200);
    await new Promise((r) => setTimeout(r, 600));
  } finally {
    await server.stop();
  }
  const records = readRecords(out);
  rmSync(dir, { recursive: true, force: true });
  assert.strictEqual(records.length, 1);
  const r = records[0];
  assert.strictEqual(r.provenance, 'real_agent');
  assert.strictEqual(r.label.mode, 'user_fetch');
  assert.strictEqual(r.network.ip, undefined);
  assert.strictEqual(r.network.ipSynthetic, false);
  assert.strictEqual(r.predictions.middleware?.actorType, 'ai_agent');
  assert.strictEqual(r.tiers.browser_sensor, null);
});

test('sensor script is found in the repository', () => {
  assert.match(loadTrackerScript(), /api\/v1\/events/);
});

test('rawGet sends only the given headers', async () => {
  const site = new TestSite({ runId: 'raw', trackerScript: '' });
  await site.start();
  try {
    const status = await rawGet(`${site.origin}/h/raw/script.script.server.curl/v-1/`, 'curl/8.7.1', { accept: '*/*' });
    assert.strictEqual(status, 200);
    await site.waitFor('script.script.server.curl', 'v-1', ['middleware'], 2000);
    const mw = site.visits.get('script.script.server.curl/v-1')!.middleware!;
    // Host is part of every HTTP request. It is forwarded for Web Bot Auth (@authority).
    assert.deepStrictEqual(mw.payload.visitorHeaders, { accept: '*/*', host: new URL(site.origin).host });
  } finally {
    await site.stop();
  }
});

test('pilot: rows hold hard answers apart and carry no label proxies', async () => {
  const result = await runHarness({
    filter: { vendors: ['openai', 'none'], modes: ['training_crawl', 'browser_agent', 'human_visit'], platforms: ['server', 'linux', 'ios'] },
    runId: 'pilot',
  });
  const rows = result.records.flatMap((r) => pilotRows(r));
  assert.ok(rows.length > 0);

  // GPTBot has a declared identity inside its published range: hard evidence, kept out of the model
  const gptbot = rows.find((r) => r.cellId === 'openai.training_crawl.server' && r.view === 'middleware')!;
  assert.strictEqual(gptbot.baseline.hard, true);
  assert.strictEqual(gptbot.label.actorType, 'ai_crawler');
  // A crawler sends no JavaScript, so it has no sensor or combined row
  assert.ok(!rows.some((r) => r.cellId === 'openai.training_crawl.server' && r.view !== 'middleware'));

  // A person visiting directly is open: scored by the model
  const human = rows.find((r) => r.cellId.startsWith('human.human_visit.linux') && r.view === 'combined')!;
  assert.strictEqual(human.baseline.hard, false);
  assert.strictEqual(human.label.actorType, 'human_browser');

  // No identifiers, addresses or profile-construction fields among the features
  const banned = /^(ip_|asn|rdns|path|run_|runid|cell|visit|host|basis|provenance|source)|ua_length|hdr_count|viewport/i;
  for (const r of rows) {
    for (const name of Object.keys(r.features)) assert.ok(!banned.test(name), `feature ${name} is a label proxy`);
    assert.ok(!('ip' in r), 'no address in a row');
    assert.ok(Object.values(r.features).every((v) => typeof v === 'number'), 'features are numbers only');
  }

  // Behaviour and network features are tagged so results can be reported without them
  const withBehavior = rows.find((r) => r.view === 'combined' && 'cs_interaction_count' in r.features)!;
  assert.ok(withBehavior.behaviorFeatures.includes('cs_interaction_count'));
  assert.ok(withBehavior.networkFeatures.includes('net_residential_or_mobile'));
  assert.ok(withBehavior.referralFeatures.includes('referral_direct'));
});

test('pilot: groups hold out whole vendors and whole control groups', async () => {
  const result = await runHarness({ filter: { vendors: ['openai', 'none'], modes: ['browser_agent', 'human_visit', 'script'], platforms: ['linux', 'ios', 'server'] }, runId: 'grp' });
  const groups = new Set(result.records.map((r) => pilotGroup(r)));
  assert.ok(groups.has('vendor:openai'));
  assert.ok(groups.has('human:ios') && groups.has('human:linux'));
  assert.ok([...groups].some((g) => g.startsWith('cell:script.')));
  // Repeats of one cell always share a group
  for (const r of result.records) assert.strictEqual(pilotGroup(r), pilotGroup(result.records.find((o) => o.cellId === r.cellId)!));
});

test('matrix: shortcut controls give agents referrers and people no behavior signals', async () => {
  const { cells } = buildMatrix({ vendors: ['none'], modes: ['browser_agent', 'human_visit'] });
  const refAgent = cells.find((c) => c.id === 'agent.browser_agent.linux.ref_ai')!;
  assert.strictEqual(refAgent.label.actorType, 'ai_agent');
  assert.strictEqual(refAgent.label.referralType, 'ai_answer');
  assert.ok(refAgent.referrer);
  assert.ok(cells.some((c) => c.id === 'agent.browser_agent.windows.cloud' && c.label.platform === 'windows' && c.ipSource === 'datacenter'));
  assert.ok(cells.some((c) => c.id === 'agent.browser_agent.macos.scripted' && c.sensor?.scripted));
  const person = cells.find((c) => c.id === 'human.human_visit.linux.direct_default')!;
  assert.strictEqual(person.sensor?.behavior, false);

  // With behaviour off, a person and an agent send the same sensor fields
  const result = await runHarness({ filter: { vendors: ['none'], modes: ['browser_agent', 'human_visit'], platforms: ['linux'] }, runId: 'sc' });
  const sensorOf = (cellId: string) => result.records.find((r) => r.cellId === cellId)!.tiers.browser_sensor!.payload.clientSignals;
  const human = sensorOf('human.human_visit.linux.direct_default');
  const agent = sensorOf('agent.browser_agent.linux.ref_search');
  for (const f of ['webglRenderer', 'mouseEntropy', 'scrollEntropy', 'pointerStraightness', 'pointerSpeedCv', 'clickWithoutPointer']) {
    assert.strictEqual(human[f], undefined, `human ${f} omitted`);
    assert.strictEqual(agent[f], undefined, `agent ${f} omitted`);
  }
  assert.strictEqual(human.interactionCount, 0);
  assert.strictEqual(agent.interactionCount, 0);
});

test('pilot: the state shown to a decision model carries no id, path, address or referrer', async () => {
  const result = await runHarness({
    filter: { vendors: ['none', 'anthropic'], modes: ['browser_agent', 'human_visit', 'app_link_click'], platforms: ['linux', 'android'] },
    runId: 'state',
  });
  const rows = result.records.flatMap((r) => pilotRows(r));
  assert.ok(rows.length > 10);
  for (const r of rows) {
    const text = JSON.stringify(r.state);
    for (const bad of ['/h/', r.cellId, r.visitId, r.runId, 'sim_', '127.0.0.1', '203.0.113', '198.51.100']) {
      assert.ok(!text.includes(bad), `state of ${r.cellId} contains ${bad}`);
    }
    assert.ok(!('host' in r.state.headers) && !('referer' in r.state.headers));
    assert.ok(r.state.signals.every((s) => !/^(ip_|referred_by|human_interaction|software_rasterizer|keyboard_or_touch)/.test(s)));
  }
});

test('real runs: every listed cell exists, groups are not empty, and no cell claims a referrer or behavior off', () => {
  const { cells } = buildMatrix();
  const ids = new Set(cells.map((c) => c.id));
  for (const g of RUN_GROUPS) {
    assert.ok(g.cellIds.length > 0, `${g.id} is not empty`);
    for (const id of g.cellIds) {
      assert.ok(ids.has(id), `${g.id}: ${id} is in the matrix`);
      assert.ok(!/_default$|\.ref_|\.search$|\.social$|\.scripted$/.test(id), `${id} would carry a label a real visit cannot match`);
    }
  }
  assert.strictEqual(runGroupsFor(cells).length, RUN_GROUPS.length);
  assert.ok(RUN_GROUPS.find((g) => g.id === 'run1')!.cellIds.every((id) => !id.startsWith('agent.')), 'run 1 uses vendor cells');
});

test('real runs: the links go to a local file and the public site does not serve them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-harness-'));
  const server = await serveForAgents({ port: 0, runId: 'linkrun', outPath: join(dir, 'x.jsonl'), rdns: false, webBotAuth: false });
  try {
    const html = renderLinksHtml('linkrun', server.urls);
    for (const g of RUN_GROUPS) for (const id of g.cellIds) assert.ok(html.includes(`/h/linkrun/${id}/`), id);
    for (const path of ['/', '/links', '/links.html']) {
      const res = await fetch(server.site.origin + path);
      assert.strictEqual(res.status, 404, path);
    }
    const robots = await (await fetch(server.site.origin + '/robots.txt')).text();
    assert.ok(!/Disallow:\s*\/h\//.test(robots), 'robots.txt does not block the harness pages');
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('serve: a signed request from an unlisted agent is checked and recorded', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-harness-'));
  const out = join(dir, 'signed.jsonl');
  const server = await serveForAgents({ port: 0, runId: 'sigrun', outPath: out, rdns: false, settleMs: 200, filter: { vendors: ['openai'] } });
  try {
    const target = server.urls.find((u) => u.cell.id === 'openai.browser_agent.linux')!;
    const res = await fetch(target.url, {
      headers: {
        'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'signature-agent': '"https://unlisted-agent.example"',
        'signature-input': `sig1=("@authority" "signature-agent");created=${Math.floor(Date.now() / 1000)};keyid="abc";alg="ed25519";tag="web-bot-auth"`,
        signature: 'sig1=:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==:',
      },
    });
    assert.strictEqual(res.status, 200);
    await new Promise((r) => setTimeout(r, 700));
  } finally {
    await server.stop();
  }
  const [r] = readRecords(out);
  rmSync(dir, { recursive: true, force: true });
  assert.ok(r.network.signature, 'the signature result is stored');
  assert.strictEqual(r.network.signature!.status, 'unlisted_agent');
  assert.ok(r.predictions.middleware!.evidence.some((e) => e.startsWith('signed_agent_unlisted')), 'the classifier counted it');
});

test('inspect: prints the label, evidence and sensor fields, and flags a browser visit with no beacon', async () => {
  const result = await runHarness({ filter: { vendors: ['none'], modes: ['human_visit'], platforms: ['linux'] }, runId: 'insp' });
  const full = result.records.find((r) => r.cellId === 'human.human_visit.linux.direct')!;
  const text = inspectRecords([full]);
  assert.match(text, /human\.human_visit\.linux\.direct/);
  assert.match(text, /sensor \(behavior fields present\)/);
  assert.match(text, /evidence:/);
  assert.deepStrictEqual(recordFlags(full), []);
  const noBeacon = { ...full, tiers: { ...full.tiers, browser_sensor: null } };
  assert.ok(recordFlags(noBeacon).includes('no_sensor_beacon'));
  assert.match(inspectRecords([noBeacon]), /CHECK: no_sensor_beacon/);
  // A record with only the middleware tier is handled
  assert.ok(inspectRecords([{ ...full, tiers: { ...full.tiers, browser_sensor: null }, predictions: { middleware: full.predictions.middleware } }]).includes('sensor: none'));
});

test('sessions: a plan is repeatable and follows the pattern', () => {
  const a = planSession(patternFor('training_crawl', false), seededRandom('x'));
  const b = planSession(patternFor('training_crawl', false), seededRandom('x'));
  assert.deepStrictEqual(a, b);
  assert.ok(a.robotsAt !== undefined && a.robotsAt < a.viewAt[0]);
  assert.ok(a.viewAt.length >= 8 && a.viewAt.length <= 30);
  assert.ok(a.viewAt.every((t, i) => i === 0 || t > a.viewAt[i - 1]));
  const person = planSession(patternFor('human_visit', false), seededRandom('y'));
  assert.strictEqual(person.robotsAt, undefined);
});

test('sessions: the control gives every mode the same pattern', () => {
  const modes = ['training_crawl', 'human_visit', 'script', 'browser_agent'] as const;
  const ids = new Set(modes.map((m) => patternFor(m, true).id));
  assert.strictEqual(ids.size, 1);
  assert.strictEqual(patternFor('script', true).robots, false);
  assert.ok(modes.every((m) => patternFor(m, false).basis === 'assumed'));
});

test('sessions: one visitor identity per session, and the report reads the records', async () => {
  const result = await runSessions({ filter: { vendors: ['none'], modes: ['human_visit', 'script'], platforms: ['linux', 'server'] }, sessionsPerCell: 2, runId: 'sess' });
  assert.ok(result.records.length >= 4);
  for (const r of result.records) {
    assert.strictEqual(r.schema, 'trafficpulse.harness.session/1');
    assert.strictEqual(r.provenance, 'simulated');
    assert.ok(r.pageViews >= 1);
    // A middleware-only site stores no sensor event. Both tiers store at least as many
    assert.ok(r.events.both_tiers >= r.events.middleware_only);
  }
  const summary = summarizeSessions(result.records);
  assert.ok(summary.length >= 1);
  const md = renderSessionsMarkdown(result.records);
  assert.ok(md.includes('Site with middleware only') && md.includes('Site with middleware and browser sensor'));
  assert.ok(!md.includes('—'));
});

test('matrix: claim and undeclared-crawler cells use the pattern they imitate (DEC-027)', () => {
  const { cells } = buildMatrix({ vendors: ['none'], modes: ['script', 'browser_agent'] });
  const claim = cells.find((c) => c.id === 'claim.script.server.claims_chatgpt_user')!;
  assert.strictEqual(claim.label.actorType, 'automation_tool');
  assert.ok(/ChatGPT-User/.test(claim.userAgent));
  assert.strictEqual(claim.ipSource, 'datacenter');
  assert.strictEqual(patternFor(claim.label.mode, false, claim.sessionPattern).id, 'single_fetch');
  const indexer = cells.find((c) => c.id === 'claim.script.server.claims_search_indexer')!;
  assert.strictEqual(patternFor(indexer.label.mode, false, indexer.sessionPattern).robots, true);
  // The control still gives every cell one shared pattern
  assert.strictEqual(patternFor(indexer.label.mode, true, indexer.sessionPattern).id, 'control_same_for_all');
  assert.ok(cells.some((c) => c.id === 'crawler.script.server.undeclared_residential' && c.ipSource === 'residential'));
  assert.ok(cells.some((c) => c.id === 'agent.browser_agent.linux.cloud' && c.label.actorType === 'ai_agent' && c.ipSource === 'datacenter'));
  assert.throws(() => patternFor('script', false, 'no_such_pattern'));
  assert.strictEqual(buildMatrix().cells.length, 148);
  // No real agent belongs on a claim or undeclared-crawler cell, and run 4 has the Linux cloud cell
  const grouped = new Set(RUN_GROUPS.flatMap((g) => g.cellIds));
  assert.ok([...grouped].every((id) => !id.startsWith('claim.') && !id.startsWith('crawler.')));
  assert.ok(RUN_GROUPS.find((g) => g.id === 'run4')!.cellIds.includes('agent.browser_agent.linux.cloud'));
});

test('network: cells that name a range list get an address from that list alone', () => {
  const { cells } = buildMatrix();
  const named = cells.filter((c) => c.ipSource === 'vendor_published' && c.rangeList);
  const lists = named.map((c) => c.rangeList).sort();
  assert.deepStrictEqual(lists, ['ChatGPT-User', 'GPTBot', 'OAI-SearchBot', 'Perplexity-User', 'PerplexityBot']);
  for (const cell of named) {
    const info = Object.values(VERIFIED_NETWORKS).find((n) => n.actorFamily === cell.label.family)!;
    for (const seq of [0, 7, 99]) {
      const { ip } = simulateNetwork(cell, seq);
      assert.ok(matchIpToCidrs(ip, info.lists![cell.rangeList!].cidrs).matches, `${cell.id} ${ip}`);
      for (const [name, l] of Object.entries(info.lists!)) {
        if (name !== cell.rangeList && cell.rangeList !== 'GPTBot') assert.ok(!matchIpToCidrs(ip, l.cidrs).matches, `${cell.id} ${ip} is also in ${name}`);
      }
    }
  }
});

test('serve: the records endpoint is off by default and needs the bearer token', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-harness-'));
  const out = join(dir, 'rec.jsonl');
  writeFileSync(out, '{"schema":"x"}\n');
  const token = 'a-long-test-token-0123456789abcdef';
  const off = await serveForAgents({ port: 0, runId: 'recoff', outPath: out, rdns: false, webBotAuth: false });
  const on = await serveForAgents({ port: 0, runId: 'recon', outPath: out, rdns: false, webBotAuth: false, recordsToken: token });
  const short = await serveForAgents({ port: 0, runId: 'recshort', outPath: out, rdns: false, webBotAuth: false, recordsToken: 'short' });
  try {
    assert.strictEqual((await fetch(off.site.origin + '/_records', { headers: { authorization: `Bearer ${token}` } })).status, 404);
    assert.strictEqual((await fetch(on.site.origin + '/_records')).status, 404);
    assert.strictEqual((await fetch(on.site.origin + '/_records', { headers: { authorization: 'Bearer wrong' } })).status, 404);
    assert.strictEqual((await fetch(on.site.origin + '/_records', { method: 'POST', headers: { authorization: `Bearer ${token}` } })).status, 404);
    assert.strictEqual((await fetch(short.site.origin + '/_records', { headers: { authorization: 'Bearer short' } })).status, 404);
    const ok = await fetch(on.site.origin + '/_records', { headers: { authorization: `Bearer ${token}` } });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(await ok.text(), '{"schema":"x"}\n');
  } finally {
    await off.stop();
    await on.stop();
    await short.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('serve: the client address is the entry the trusted hops select, never a client-supplied one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-harness-'));
  const addresses: Record<number, string | undefined> = {};
  for (const hops of [1, 2, 4]) {
    const server = await serveForAgents({ port: 0, runId: `xff${hops}`, outPath: join(dir, `x${hops}.jsonl`), rdns: false, webBotAuth: false, settleMs: 5000, trustForwardedFor: true, forwardedHops: hops, filter: { vendors: ['openai'], modes: ['training_crawl'] } });
    try {
      const target = server.urls[0];
      // forged.left is what a visitor can write; 198.51.100.7 is added by the proxy nearest the site
      await fetch(target.url, { headers: { 'x-forwarded-for': '6.6.6.6, 203.0.113.9, 198.51.100.7', 'user-agent': 'GPTBot/1.2' } });
      await new Promise((r) => setTimeout(r, 250));
      const visit = [...server.site.visits.values()][0];
      addresses[hops] = visit?.middleware?.payload.clientIp as string | undefined;
    } finally {
      await server.stop();
    }
  }
  rmSync(dir, { recursive: true, force: true });
  assert.strictEqual(addresses[1], '198.51.100.7');
  assert.strictEqual(addresses[2], '203.0.113.9');
  // Too few entries: none of the forwarded values is used, the connection's own address is
  assert.ok(addresses[4] && !['6.6.6.6', '203.0.113.9', '198.51.100.7'].includes(addresses[4]), String(addresses[4]));
});
