import { HarnessRecord } from './dataset';

const SENSOR_FIELDS = [
  'webdriver', 'hasChromeObject', 'hasPlugins', 'screenConsistency', 'navigatorConsistency', 'languagesPresent', 'windowConsistency', 'jsTimingMs',
  'webglRenderer', 'mouseEntropy', 'scrollEntropy', 'pointerStraightness', 'pointerSpeedCv', 'clickWithoutPointer', 'interactionCount', 'dwellTimeMs',
];
const BEHAVIOR_FIELDS = ['webglRenderer', 'mouseEntropy', 'scrollEntropy', 'pointerStraightness', 'pointerSpeedCv', 'clickWithoutPointer'];
const DECLARED_BOT = /bot|crawler|spider|gpt|claude|perplexity|ai2|fetcher|agent/i;

/** Short flags that say a record needs a second look before it is trusted as a clean visit. */
export function recordFlags(r: HarnessRecord): string[] {
  const flags: string[] = [];
  const sensor = r.tiers.browser_sensor;
  const mw = r.tiers.middleware;
  const browserLabel = ['browser_agent', 'human_visit', 'app_link_click'].includes(r.label.mode);
  if (browserLabel && !sensor) flags.push('no_sensor_beacon');
  if (browserLabel && !mw) flags.push('no_middleware_request');
  const ua = String(mw?.payload.userAgent || '');
  if (browserLabel && DECLARED_BOT.test(ua) && !/Mozilla\/5\.0 \([^)]*\) AppleWebKit.*Safari/.test(ua)) flags.push('middleware_ua_looks_like_a_fetcher');
  if (browserLabel && sensor && mw && sensor.payload.userAgent && mw.payload.userAgent && sensor.payload.userAgent !== mw.payload.userAgent) flags.push('sensor_and_middleware_ua_differ');
  return flags;
}

function fmt(v: unknown): string {
  return v === undefined ? '-' : typeof v === 'string' ? v.slice(0, 40) : String(v);
}

/** Plain-text view of each record: label, stored predictions, evidence, sensor fields and flags. */
export function inspectRecords(records: HarnessRecord[]): string {
  const out: string[] = [];
  for (const r of records) {
    out.push(`${r.cellId}  visit ${r.visitId}  provenance ${r.provenance}  classifier ${r.classifierVersion}`);
    out.push(`  label: ${r.label.actorType}/${r.label.mode}/${r.label.platform}${r.label.vendor && r.label.vendor !== 'none' ? `/${r.label.vendor}` : ''}`);
    out.push(`  network: ${r.network.networkType}${r.network.asn ? ` AS${r.network.asn}` : ''}${r.network.basis ? ` basis:${r.network.basis}` : ''}${r.network.forwarding ? ` xff_entries:${r.network.forwarding.forwardedForEntries} signature_headers:${r.network.forwarding.signatureHeaders}` : ''}${r.network.rdns ? ` rdns:${r.network.rdns.status}` : ''}${r.network.signature ? ` signature:${r.network.signature.status}${r.network.signature.agent ? `:${r.network.signature.agent}` : ''}` : ''}`);
    for (const view of ['middleware', 'browser_sensor', 'combined'] as const) {
      const p = r.predictions[view];
      if (!p) continue;
      out.push(`  ${view}: ${p.actorType} (${p.confidence}, ${p.decidedBy})`);
      if (view === 'combined' || (view === 'middleware' && !r.predictions.combined)) out.push(`    evidence: ${(p.evidence || []).join(', ') || '-'}`);
    }
    const cs = r.tiers.browser_sensor?.payload.clientSignals as Record<string, unknown> | undefined;
    if (cs) {
      const behaviorPresent = BEHAVIOR_FIELDS.some((f) => cs[f] !== undefined);
      out.push(`  sensor (behavior fields ${behaviorPresent ? 'present' : 'absent'}): ${SENSOR_FIELDS.filter((f) => cs[f] !== undefined).map((f) => `${f}=${fmt(cs[f])}`).join(' ')}`);
    } else {
      out.push('  sensor: none');
    }
    const flags = recordFlags(r);
    if (flags.length) out.push(`  CHECK: ${flags.join(', ')}`);
    out.push('');
  }
  return out.join('\n');
}
