import { writeFileSync, mkdirSync } from 'node:fs';
import { applyAblation } from './ablation';
import { dirname } from 'node:path';
import {
  ClientTelemetrySignals,
  KnownFacts,
  NetworkEvidence,
  RequestMetadata,
  buildDecisionInput,
  detectReferral,
  getDefaultKnownFacts,
  HARD_EVIDENCE_PREFIXES,
  readHeader,
} from '@trafficpulse/classifier';
import type { DecisionState } from '@trafficpulse/classifier';
import type { HarnessRecord, Prediction } from './dataset';

/**
 * Feature export for the decision-model pilot (README Phase 2, item 7).
 *
 * Every record is turned into one row per view: what the middleware saw, what the browser
 * sensor saw, and both together. Rows hold the true label, the classifier's answer for
 * the same view (the baseline), and numeric features for the learned models.
 *
 * Features are built with the classifier's own evidence code, so the learned model and
 * the hand-set weights read the same inputs. Nothing that identifies a cell is a feature: not
 * the IP, the AS number, the reverse DNS name, the path, run, cell or visit ids, the Host
 * header, the profile basis or the provenance, and not the User-Agent length, header count or
 * viewport size, which only mirror how the harness builds each profile. Network type,
 * referral and behaviour signals are features, but they are tagged so results can be reported
 * without them.
 */

export const PILOT_SCHEMA = 'trafficpulse.pilot.row/1';

export type PilotView = 'middleware' | 'sensor' | 'combined';
export const PILOT_VIEWS: readonly PilotView[] = ['middleware', 'sensor', 'combined'];

/** What a decision model that reads text is shown (shared with the server: classifier `buildDecisionInput`). */
export type PilotState = DecisionState;

export interface PilotRow {
  schema: typeof PILOT_SCHEMA;
  view: PilotView;
  /** Group used to hold data out: whole vendors, or whole control groups. Never random events. */
  group: string;
  runId: string;
  cellId: string;
  visitId: string;
  provenance: string;
  /** Driven-browser rows: plain or stealth. Absent for other provenances. */
  browserVariant?: string;
  label: { actorType: string; mode: string; platform: string; vendor: string };
  /** The classifier's answer for this view. */
  baseline: {
    actorType: string;
    confidence: number;
    decidedBy: string;
    scores?: Record<string, number>;
    /** True when a verified identity or a vendor-range IP settled the answer (layers 1 to 3 closed it). */
    hard: boolean;
  };
  /** Feature values by name. Booleans are 0 or 1. */
  features: Record<string, number>;
  /** Names of the features that depend on the network lookup. */
  networkFeatures: string[];
  /** Names of the features that need opt-in behaviour signals. */
  behaviorFeatures: string[];
  /** Names of the referral features (see REFERRAL_EVIDENCE_PREFIXES). */
  referralFeatures: string[];
  /**
   * What a decision model that reads text is shown: only the inputs of the `base` feature set.
   * No path, id, address, Host header, referrer, network type or behaviour signal.
   */
  state: PilotState;
}

/** Group name for hold-out splits: a vendor, or a control group that cannot leak into a sibling cell. */
export function pilotGroup(r: HarnessRecord): string {
  if (r.label.vendor && r.label.vendor !== 'none') return `vendor:${r.label.vendor}`;
  if (r.label.mode === 'human_visit') return `human:${r.label.platform}`;
  // The undeclared crawler cells share a User-Agent and differ only by network, so they are held out together
  if (r.label.family === 'UndeclaredCrawler') return 'crawler:undeclared';
  // Agent controls: hold out one variant (referrer, cloud, scripted) on every platform at once
  if (r.label.mode === 'browser_agent') return `agentctl:${r.cellId.split('.').pop()}`;
  return `cell:${r.cellId}`;
}

function viewMetadata(r: HarnessRecord, view: PilotView, includeNet: boolean): { meta: RequestMetadata; payload: Record<string, any>; rawSignals?: ClientTelemetrySignals } | null {
  const mw = r.tiers.middleware;
  const sensor = r.tiers.browser_sensor;
  const net: NetworkEvidence = { networkType: (r.network.networkType as NetworkEvidence['networkType']) || 'unknown' };
  const facts: KnownFacts = getDefaultKnownFacts();
  let base: Omit<RequestMetadata, 'enrichment' | 'ip'>;
  let payload: Record<string, any>;
  if (view === 'middleware') {
    if (!mw) return null;
    payload = mw.payload;
    base = { userAgent: payload.userAgent || '', headers: payload.visitorHeaders };
  } else if (view === 'sensor') {
    if (!sensor) return null;
    payload = sensor.payload;
    base = { userAgent: payload.userAgent || '', headers: sensor.transportHeaders, clientSignals: payload.clientSignals };
  } else {
    if (!mw || !sensor) return null;
    payload = mw.payload;
    base = { userAgent: payload.userAgent || '', headers: payload.visitorHeaders, clientSignals: sensor.payload.clientSignals };
  }
  const appPackage = readHeader(base.headers, 'x-requested-with') || undefined;
  const referral = detectReferral({ referer: payload.referer, utmSource: payload.utmSource, appPackage }, facts);
  const meta: RequestMetadata = {
    ...base,
    clientSignals: applyAblation(base.clientSignals),
    // The IP is never passed: it would let the evidence code match vendor ranges, which is
    // hard evidence and handled outside the model.
    enrichment: { referral: { type: referral.type, source: referral.source }, ...(includeNet ? { network: net } : {}) },
  };
  return { meta, payload, rawSignals: base.clientSignals };
}

function baselineFor(r: HarnessRecord, view: PilotView): Prediction | undefined {
  if (view === 'middleware') return r.predictions.middleware;
  if (view === 'sensor') return r.predictions.browser_sensor;
  return r.predictions.combined;
}

/** Builds the rows of one record, one per view the record has. */
export function pilotRows(r: HarnessRecord): PilotRow[] {
  const rows: PilotRow[] = [];
  const facts = getDefaultKnownFacts();
  for (const view of PILOT_VIEWS) {
    const baseline = baselineFor(r, view);
    const withNet = viewMetadata(r, view, true);
    if (!baseline || !withNet) continue;
    const { meta, payload, rawSignals } = withNet;
    const input = buildDecisionInput(meta, facts, { networkType: r.network.networkType || 'unknown', rawHasPlugins: rawSignals?.hasPlugins });
    void payload;
    const { features, networkFeatures, behaviorFeatures, referralFeatures, state } = input;

    const hard = baseline.decidedBy === 'fast_path' || baseline.evidence.some((e) => HARD_EVIDENCE_PREFIXES.some((p) => e.startsWith(p)));
    rows.push({
      schema: PILOT_SCHEMA,
      view,
      group: pilotGroup(r),
      runId: r.runId,
      cellId: r.cellId,
      visitId: r.visitId,
      provenance: r.provenance,
      ...(r.browser ? { browserVariant: r.browser.variant } : {}),
      label: { actorType: r.label.actorType, mode: r.label.mode, platform: r.label.platform, vendor: r.label.vendor },
      baseline: {
        actorType: baseline.actorType,
        confidence: baseline.confidence,
        decidedBy: baseline.decidedBy || 'unknown',
        scores: baseline.scores,
        hard,
      },
      features,
      networkFeatures,
      behaviorFeatures,
      referralFeatures,
      state,
    });
  }
  return rows;
}

export function writePilotRows(path: string, rows: PilotRow[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}
