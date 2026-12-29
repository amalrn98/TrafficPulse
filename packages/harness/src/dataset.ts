import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { applyAblation } from './ablation';
import { dirname } from 'node:path';
import {
  CLASSIFIER_VERSION,
  ClassificationResult,
  KnownFacts,
  NetworkEvidence,
  RdnsEvidence,
  RequestMetadata,
  SignatureEvidence,
  TrafficClassifier,
  detectReferral,
  getDefaultKnownFacts,
  readHeader,
} from '@trafficpulse/classifier';
import { GroundTruth } from './types';
import { ForwardingFacts, Tier, VisitObservations } from './site';

export const DATASET_SCHEMA = 'trafficpulse.harness.event/1';

/**
 * Where a record's traffic came from.
 * - simulated: the harness replayed the cell's profile with plain HTTP requests, and
 *   built the sensor payload from the profile. IP and network lookups are synthetic.
 * - driven_browser: a real Chromium driven by Playwright with the cell's profile ran
 *   the real sensor. Network lookups are synthetic.
 * - real_agent: a real vendor agent or crawler visited the cell's URL.
 * Only real_agent records show what vendors really send. The other two show what each
 * tier would see if the profile is right.
 */
export type Provenance = 'simulated' | 'driven_browser' | 'real_agent';

/** The label-relevant parts of a classification, as stored in the dataset. */
export interface Prediction {
  actorType: string;
  actorName?: string;
  actorFamily: string;
  /** Mode of a declared agent (for example search_index). */
  agentMode?: string;
  verificationStatus: string;
  confidence: number;
  decidedBy?: string;
  scores?: Record<string, number>;
  reasonCodes: string[];
  evidence: string[];
  referralType: string;
  referralSource?: string;
  /** Client environment (separate axis from the actor label). */
  client?: { os: string; browser: string; mobile?: boolean; inApp: boolean; app?: string; mismatches: string[] };
}

export interface TierView {
  /** The payload the tier sent, as the ingestion API receives it. */
  payload: Record<string, any>;
  /** Allowlisted transport headers (browser sensor only). */
  transportHeaders?: Record<string, string>;
}

export interface BrowserRecord {
  variant: 'plain' | 'stealth';
  /** Names of the patches applied (stealth only). */
  patches?: string[];
  chromium: string;
  headless: boolean;
}

export interface HarnessRecord {
  schema: typeof DATASET_SCHEMA;
  runId: string;
  cellId: string;
  visitId: string;
  recordedAt: string;
  provenance: Provenance;
  /** Driven-browser rows only: which browser ran and whether it was patched. Stealth rows are kept apart from plain ones. */
  browser?: BrowserRecord;
  label: GroundTruth;
  network: {
    /** Present only for synthetic addresses. Real addresses are never stored. */
    ip?: string;
    ipSynthetic: boolean;
    networkType: string;
    asn?: number;
    /** Why the network type was decided (for example asn_not_hosting), or why it is unknown (invalid_ip, no_asn_data, not_routed). */
    basis?: string;
    /** Counts and flags about the request's forwarding headers (real-agent runs only). */
    forwarding?: ForwardingFacts;
    rdns?: RdnsEvidence;
    /** Web Bot Auth result (real-agent runs only). */
    signature?: { status: string; agent?: string };
  };
  /** What each tier saw. null means the tier saw nothing (for example, no JS ran). */
  tiers: Record<Tier, TierView | null>;
  /** The classifier's answer for each view: each tier alone, and both together. */
  predictions: Partial<Record<Tier | 'combined', Prediction>>;
  classifierVersion: string;
}

export interface NetworkFacts {
  ip?: string;
  ipSynthetic: boolean;
  network: NetworkEvidence;
  rdns?: RdnsEvidence;
  /** Web Bot Auth result for the visitor's request, checked by `serve` (real agents only). */
  signature?: SignatureEvidence;
}

/**
 * Builds a dataset record from a visit's observations. Each tier is classified on its
 * own (what a site with only that tier would get), and the two are classified together
 * (what a site with both tiers gets).
 */
export function buildRecord(args: {
  visit: VisitObservations;
  label: GroundTruth;
  provenance: Provenance;
  browser?: BrowserRecord;
  net: NetworkFacts;
  facts?: KnownFacts;
}): HarnessRecord {
  const { visit, label, provenance, net } = args;
  const facts = args.facts || getDefaultKnownFacts();
  const mw = visit.middleware;
  const sensor = visit.browser_sensor;

  const sanitize = (payload: Record<string, any>) => {
    const clean = stripRawIp(payload);
    if (provenance === 'real_agent' && typeof clean.referer === 'string') {
      try {
        const u = new URL(clean.referer);
        u.search = '';
        u.hash = '';
        clean.referer = u.toString();
      } catch {
        clean.referer = clean.referer.split(/[?#]/)[0];
      }
    }
    return clean;
  };

  const tiers: Record<Tier, TierView | null> = {
    middleware: mw ? { payload: sanitize(mw.payload) } : null,
    browser_sensor: sensor ? { payload: sanitize(sensor.payload), transportHeaders: sensor.transportHeaders } : null,
  };

  const predictions: HarnessRecord['predictions'] = {};
  if (mw) {
    predictions.middleware = predict(
      { userAgent: mw.payload.userAgent || '', path: mw.payload.path, headers: mw.payload.visitorHeaders },
      mw.payload,
      net,
      facts,
      true
    );
  }
  if (sensor) {
    predictions.browser_sensor = predict(
      { userAgent: sensor.payload.userAgent || '', path: sensor.payload.path, headers: sensor.transportHeaders, clientSignals: sensor.payload.clientSignals },
      sensor.payload,
      net,
      facts
    );
  }
  if (mw && sensor) {
    predictions.combined = predict(
      { userAgent: mw.payload.userAgent || '', path: mw.payload.path, headers: mw.payload.visitorHeaders, clientSignals: sensor.payload.clientSignals },
      mw.payload,
      net,
      facts,
      true
    );
  }

  return {
    schema: DATASET_SCHEMA,
    runId: visit.runId,
    cellId: visit.cellId,
    visitId: visit.visitId,
    recordedAt: new Date().toISOString(),
    provenance,
    ...(args.browser ? { browser: args.browser } : {}),
    label,
    network: {
      ip: net.ipSynthetic ? net.ip : undefined,
      ipSynthetic: net.ipSynthetic,
      networkType: net.network.networkType,
      asn: net.network.asn,
      basis: net.network.basis,
      forwarding: visit.forwarding,
      rdns: net.rdns,
      signature: net.signature ? { status: net.signature.status, agent: net.signature.agent } : undefined,
    },
    tiers,
    predictions,
    classifierVersion: CLASSIFIER_VERSION,
  };
}

function predict(
  base: Omit<RequestMetadata, 'ip' | 'enrichment'>,
  payload: Record<string, any>,
  net: NetworkFacts,
  facts: KnownFacts,
  withSignature = false
): Prediction {
  const appPackage = readHeader(base.headers, 'x-requested-with') || undefined;
  const referral = detectReferral({ referer: payload.referer, utmSource: payload.utmSource, appPackage }, facts);
  const meta: RequestMetadata = {
    ...base,
    clientSignals: applyAblation(base.clientSignals),
    ip: net.ip,
    enrichment: {
      network: net.network,
      rdns: net.rdns,
      referral: { type: referral.type, source: referral.source },
      // Only the visitor's own request can carry a signature, not the sensor's beacon.
      signature: withSignature ? net.signature : undefined,
    },
  };
  return summarize(TrafficClassifier.classify(meta, facts), referral.type, referral.source);
}

function summarize(c: ClassificationResult, referralType: string, referralSource?: string): Prediction {
  return {
    actorType: c.actorType,
    actorName: c.actorName,
    actorFamily: c.actorFamily,
    agentMode: c.agentMode,
    verificationStatus: c.verificationStatus,
    confidence: c.confidence,
    decidedBy: c.decidedBy,
    scores: c.scores as Record<string, number> | undefined,
    reasonCodes: c.reasonCodes,
    evidence: c.evidence,
    referralType,
    referralSource,
    client: c.clientEnvironment
      ? {
          os: c.clientEnvironment.os,
          browser: c.clientEnvironment.browser,
          mobile: c.clientEnvironment.mobile,
          inApp: c.clientEnvironment.inApp,
          app: c.clientEnvironment.app,
          mismatches: c.clientEnvironment.mismatches,
        }
      : undefined,
  };
}

/** The middleware forwards the visitor IP. The dataset keeps network facts instead. */
function stripRawIp(payload: Record<string, any>): Record<string, any> {
  const { clientIp: _drop, ...rest } = payload;
  return rest;
}

export function appendRecords(path: string, records: HarnessRecord[]): void {
  if (!records.length) return;
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

export function readRecords(path: string): HarnessRecord[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as HarnessRecord)
    .filter((r) => r.schema === DATASET_SCHEMA);
}
