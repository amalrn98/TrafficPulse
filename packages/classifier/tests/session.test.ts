import { test } from 'node:test';
import assert from 'node:assert';
import { classifySession, describeSession, NO_BEACON_DELAY_MS, sessionInteraction, SessionEventInput, SESSION_CONFIDENCE_CAP } from '../src/session';

const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const humanScores = { human_browser: 0.72, ai_agent: 0.12, automation_tool: 0.08, ai_crawler: 0.04, search_crawler: 0.04 };

function pageViews(n: number, gapSec: number | ((i: number) => number), make: (i: number) => Partial<SessionEventInput>): SessionEventInput[] {
  const out: SessionEventInput[] = [];
  let t = T0;
  for (let i = 0; i < n; i++) {
    out.push({ timestamp: t, path: `/p/${i}`, actorType: 'human_browser', verificationStatus: 'inferred', confidence: 0.7, ranJs: false, ...make(i) });
    t += 1000 * (typeof gapSec === 'number' ? gapSec : gapSec(i));
  }
  return out;
}

test('session: a single request keeps its own label', () => {
  const r = classifySession([{ timestamp: T0, path: '/', actorType: 'human_browser', verificationStatus: 'inferred', confidence: 0.72, scores: humanScores, ranJs: true }]);
  assert.strictEqual(r.actorType, 'human_browser');
  assert.ok(r.confidence <= SESSION_CONFIDENCE_CAP);
  assert.strictEqual(r.features.pageViews, 1);
});

test('session: middleware and sensor events of one page load are one page view', () => {
  const f = describeSession([
    { timestamp: T0, path: '/a', actorType: 'human_browser', verificationStatus: 'inferred', confidence: 0.7, ranJs: false },
    { timestamp: T0 + 1500, path: '/a', actorType: 'human_browser', verificationStatus: 'inferred', confidence: 0.7, ranJs: true, interacted: true },
    { timestamp: T0 + 60_000, path: '/a', actorType: 'human_browser', verificationStatus: 'inferred', confidence: 0.7, ranJs: true },
  ]);
  assert.strictEqual(f.pageViews, 2, 'a reload a minute later is a new page view');
  assert.strictEqual(f.jsPageViews, 2);
  assert.strictEqual(f.interactedPageViews, 1);
});

test('session: a browser that runs JS but never interacts loses its human label', () => {
  // Each request alone looks like a person (real browser, residential IP)
  const events = pageViews(6, 4, () => ({ scores: humanScores, ranJs: true, interacted: false }));
  const first = classifySession(events.slice(0, 1));
  assert.strictEqual(first.actorType, 'human_browser');
  const later = classifySession(events);
  assert.notStrictEqual(later.actorType, 'human_browser');
  assert.ok(later.evidence.includes('session:js_without_interaction'));
  assert.ok(later.evidence.includes('session:metronomic_timing'));
});

test('session: interaction across pages keeps a person human even with uneven evidence', () => {
  const weak = { human_browser: 0.5, ai_agent: 0.25, automation_tool: 0.15, ai_crawler: 0.05, search_crawler: 0.05 };
  const events = pageViews(4, (i) => [7, 40, 12, 90][i], () => ({ scores: weak, ranJs: true, interacted: true }));
  const r = classifySession(events);
  assert.strictEqual(r.actorType, 'human_browser');
  assert.ok(r.evidence.includes('session:interaction_across_pages'));
});

test('session: a fast, regular, wide crawl with no JavaScript is not a person', () => {
  const unsure = { human_browser: 0.35, ai_agent: 0.15, automation_tool: 0.35, ai_crawler: 0.1, search_crawler: 0.05 };
  const events = pageViews(12, 1, () => ({ actorType: 'unknown', confidence: 0.35, scores: unsure }));
  events.unshift({ timestamp: T0 - 500, path: '/robots.txt', actorType: 'unknown', verificationStatus: 'unverified', confidence: 0.3, ranJs: false });
  const r = classifySession(events, { siteHasSensor: true });
  // Crawler and scraper stay close without a declared User-Agent, so the label may be unknown,
  // but the person reading is ruled out.
  assert.notStrictEqual(r.actorType, 'human_browser');
  assert.ok(r.scores.human_browser < 0.05);
  assert.ok(r.scores.ai_crawler + r.scores.automation_tool > 0.8);
  for (const code of ['robots_txt', 'fast_page_rate', 'metronomic_timing', 'no_js_with_sensor', 'wide_crawl']) {
    assert.ok(r.evidence.includes(`session:${code}`), code);
  }
});

test('session: a verified request decides the session', () => {
  const events = pageViews(6, 1, () => ({ actorType: 'unknown', confidence: 0.3 }));
  events.push({ timestamp: T0 + 10_000, path: '/x', actorType: 'ai_crawler', verificationStatus: 'verified', confidence: 0.99, ranJs: false });
  const r = classifySession(events);
  assert.strictEqual(r.actorType, 'ai_crawler');
  assert.strictEqual(r.decidedBy, 'verified_request');
  assert.strictEqual(r.confidence, 0.99);
});

test('session: no sensor on the site means missing JavaScript is not evidence', () => {
  const events = pageViews(4, (i) => [20, 45, 9][i] || 30, () => ({ scores: humanScores }));
  const r = classifySession(events, { siteHasSensor: false });
  assert.strictEqual(r.actorType, 'human_browser');
  assert.ok(!r.evidence.includes('session:no_js_with_sensor'));
});

test('session: js_without_interaction needs interaction to be measurable (DEC-024)', () => {
  const run = (extra: Partial<SessionEventInput>) => classifySession(pageViews(4, 30, () => ({ ranJs: true, interacted: false, ...extra })), { siteHasSensor: true });
  // Behaviour on, nobody interacted: the rule fires
  assert.ok(run({ interactionObserved: true }).evidence.includes('session:js_without_interaction'));
  // Missing flag means observed, as before
  assert.ok(run({}).evidence.includes('session:js_without_interaction'));
  // Behaviour off: interaction was never measured, so a person is not marked idle
  const off = run({ interactionObserved: false });
  assert.ok(!off.evidence.includes('session:js_without_interaction'));
  assert.strictEqual(off.features.observedJsPageViews, 0);
});

test('session: sessionInteraction reads behavior-only fields', () => {
  assert.deepStrictEqual(sessionInteraction(undefined), { interacted: false, interactionObserved: false });
  // Behaviour off: the sensor still sends interactionCount 0 and no entropy fields
  assert.deepStrictEqual(sessionInteraction({ interactionCount: 0, dwellTimeMs: 4000 }), { interacted: false, interactionObserved: false });
  // Behaviour on, no movement: observed, not interacted
  assert.deepStrictEqual(sessionInteraction({ mouseEntropy: 0, scrollEntropy: 0, interactionCount: 0 }), { interacted: false, interactionObserved: true });
  // Behaviour on, varied movement: interacted
  assert.deepStrictEqual(sessionInteraction({ mouseEntropy: 1.8, scrollEntropy: 1, interactionCount: 8, pointerSpeedCv: 0.6 }), { interacted: true, interactionObserved: true });
  // A scripted pointer is observed but is not interaction
  assert.deepStrictEqual(sessionInteraction({ mouseEntropy: 1.3, interactionCount: 8, pointerSpeedCv: 0.05 }), { interacted: false, interactionObserved: true });
});

test('session: a declared agent label below the minimum is kept when nothing contradicts it (DEC-025)', () => {
  const claimed = (i: number): Partial<SessionEventInput> => ({ actorType: 'ai_agent', verificationStatus: 'unverified', confidence: 0.55, ranJs: false });
  // One request and two page views carry the label and its own confidence
  const one = classifySession(pageViews(1, 3, claimed));
  assert.strictEqual(one.actorType, 'ai_agent');
  assert.strictEqual(one.confidence, 0.55);
  assert.ok(one.evidence.includes('session:request_label_kept'));
  assert.strictEqual(classifySession(pageViews(2, 3, claimed)).actorType, 'ai_agent');
  // Page views that disagree are not kept
  const mixed = classifySession(pageViews(2, 3, (i) => ({ ...claimed(i), actorType: i === 0 ? 'ai_agent' : 'automation_tool' })));
  assert.strictEqual(mixed.actorType, 'unknown');
  // An unknown request is never given a label
  assert.strictEqual(classifySession(pageViews(1, 3, () => ({ actorType: 'unknown', confidence: 0.3 }))).actorType, 'unknown');
  // Events that went through evidence scoring already met the threshold, so they are not kept
  const scored = classifySession(pageViews(1, 3, () => ({ actorType: 'ai_agent', confidence: 0.55, scores: { human_browser: 0.2, ai_agent: 0.4, automation_tool: 0.2, ai_crawler: 0.1, search_crawler: 0.1 } })));
  assert.strictEqual(scored.actorType, 'unknown');
  assert.ok(!scored.evidence.includes('session:request_label_kept'));
});

test('session: crawl evidence that leads to another class stops a kept label', () => {
  const events = pageViews(14, 2, () => ({ actorType: 'ai_agent', verificationStatus: 'unverified', confidence: 0.55, ranJs: false }));
  events.unshift({ timestamp: T0 - 1000, path: '/robots.txt', actorType: 'ai_agent', verificationStatus: 'unverified', confidence: 0.55, ranJs: false });
  const r = classifySession(events);
  assert.strictEqual(r.actorType, 'unknown');
  assert.ok(!r.evidence.includes('session:request_label_kept'));
});

test('session: crawl evidence supports ai_agent for declared search indexers only (DEC-026)', () => {
  const indexer = (agentMode?: string): SessionEventInput[] => {
    const events = pageViews(14, 2, () => ({ actorType: 'ai_agent', verificationStatus: 'unverified', confidence: 0.75, ranJs: false, agentMode }));
    events.unshift({ timestamp: T0 - 1000, path: '/robots.txt', actorType: 'ai_agent', verificationStatus: 'unverified', confidence: 0.75, ranJs: false, agentMode });
    return events;
  };
  // Without the mode, robots.txt and a wide crawl favour the crawler classes and the session is unknown
  assert.strictEqual(classifySession(indexer(undefined)).actorType, 'unknown');
  assert.strictEqual(classifySession(indexer('user_fetch')).actorType, 'unknown');
  // A session made of declared indexer requests keeps ai_agent, because the same evidence now supports it
  const r = classifySession(indexer('search_index'));
  assert.strictEqual(r.actorType, 'ai_agent');
  assert.ok(r.evidence.includes('session:robots_txt') && r.evidence.includes('session:wide_crawl'));
  // One request that is not from an indexer turns the extra support off
  const mixed = indexer('search_index');
  mixed[5] = { ...mixed[5], agentMode: undefined };
  assert.strictEqual(classifySession(mixed).actorType, 'unknown');
  // A declared training crawler keeps its own label and is not changed
  const training = pageViews(14, 2, () => ({ actorType: 'ai_crawler', verificationStatus: 'unverified', confidence: 0.75, ranJs: false, agentMode: 'training_crawl' }));
  assert.strictEqual(classifySession(training).actorType, 'ai_crawler');
});

test('session: a hosted page view whose sensor beacon never came is automation after the delay (DEC-046)', () => {
  // Synthetic request scores shaped like a Chrome User-Agent fetch from AWS (run 2, TinyFish fetch)
  const unsure = { human_browser: 0.19, ai_agent: 0.38, automation_tool: 0.42, ai_crawler: 0.01, search_crawler: 0.01 };
  const fetch = pageViews(1, 1, () => ({ actorType: 'unknown', confidence: 0.4, scores: unsure, networkType: 'datacenter' }));
  const early = classifySession(fetch, { siteHasSensor: true, now: T0 + 5_000 });
  assert.strictEqual(early.actorType, 'unknown', 'the beacon may still come');
  const late = classifySession(fetch, { siteHasSensor: true, now: T0 + NO_BEACON_DELAY_MS });
  assert.strictEqual(late.actorType, 'automation_tool');
  assert.ok(late.evidence.includes('session:no_beacon_hosted'));

  // Not without the sensor, not at home, not when the script ran, not for a declared crawler
  assert.ok(!classifySession(fetch, { now: T0 + 60_000 }).evidence.includes('session:no_beacon_hosted'));
  const home = pageViews(1, 1, () => ({ scores: humanScores, networkType: 'residential_or_mobile' }));
  assert.strictEqual(classifySession(home, { siteHasSensor: true, now: T0 + 60_000 }).actorType, 'human_browser');
  const ranJs = pageViews(1, 1, () => ({ scores: humanScores, networkType: 'datacenter', ranJs: true }));
  assert.ok(!classifySession(ranJs, { siteHasSensor: true, now: T0 + 60_000 }).evidence.includes('session:no_beacon_hosted'));
  const crawler = pageViews(1, 1, () => ({ actorType: 'ai_crawler', verificationStatus: 'claimed', confidence: 0.8, networkType: 'datacenter' }));
  assert.ok(!classifySession(crawler, { siteHasSensor: true, now: T0 + 60_000 }).evidence.includes('session:no_beacon_hosted'));

  // Judged at its latest request, a session sees the delay on its earlier page views
  const two = pageViews(2, 45, () => ({ actorType: 'unknown', confidence: 0.4, scores: unsure, networkType: 'datacenter' }));
  assert.strictEqual(classifySession(two, { siteHasSensor: true }).actorType, 'automation_tool');
});
