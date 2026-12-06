import { test } from 'node:test';
import assert from 'node:assert';
import { classifySession, describeSession, SessionEventInput, SESSION_CONFIDENCE_CAP } from '../src/session';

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
