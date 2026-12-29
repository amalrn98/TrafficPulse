import { buildTierReport, IntegrationTierReport } from './tiers';
import { prisma } from './prisma';
import { getSessionOverview } from './sessions';
import { getReviewSummary } from './review';
import { TrafficCategory, ActorFamily, TrafficIntent, ActorType, VerificationStatus, ActivityType } from '@trafficpulse/classifier';
import crypto from 'crypto';
import { promisify } from 'util';

const scryptAsync = promisify(crypto.scrypt) as (pw: string, salt: string, len: number) => Promise<Buffer>;
const API_KEY_FORMAT = /^tp_live_[0-9a-f]{36}$/;

export interface StoredEvent {
  id: string;
  siteId: string;
  idempotencyKey?: string | null;
  timestamp: string; // ISO string
  path: string;
  method: string;
  actorType: ActorType;
  actorName?: string | null;
  activityType: ActivityType;
  verificationStatus: VerificationStatus;
  confidence: number;
  evidence?: string | null;
  trafficCategory: TrafficCategory;
  botIdentifier?: string | null;
  actorFamily?: ActorFamily | null;
  intent?: TrafficIntent | null;
  verifiedOrigin: boolean;
  userAgent: string;
  ip?: string | null;
  referer?: string | null;
  statusCode: number;
  durationMs?: number | null;
  clientHints?: Record<string, unknown> | null;
  isDemo: boolean;
  referralType?: string | null;
  referralSource?: string | null;
  asn?: number | null;
  networkType?: string | null;
  scores?: Record<string, number> | null;
  clientOs?: string | null;
  clientBrowser?: string | null;
  clientMobile?: boolean | null;
  inAppBrowser?: boolean;
  inAppName?: string | null;
  vendorId?: string | null;
  agentMode?: string | null;
  signatureAgent?: string | null;
  signatureStatus?: string | null;
  edgeSource?: string | null;
  ja4?: string | null;
  ja3?: string | null;
  h2Fingerprint?: string | null;
  tlsVersion?: string | null;
  alpn?: string | null;
  /** 1 browser sensor, 2 server integration, 3 server integration with an edge fingerprint. Null on older events. */
  integrationTier?: number | null;
  /** Decision model (Layer 4) answer, when one ran. */
  modelName?: string | null;
  modelTop?: string | null;
  modelProbs?: Record<string, number> | null;
  modelApplied?: boolean | null;
  modelCalibrated?: boolean | null;
  confidenceType?: string | null;
}

/** Dashboard traffic mix buckets (see README). */
export const TRAFFIC_MIX_BUCKETS = [
  'ai_crawler',
  'ai_agent',
  'search_crawler',
  'automation_tool',
  'human_from_ai',
  'human_other',
  'unknown',
] as const;
export type TrafficMixBucket = (typeof TRAFFIC_MIX_BUCKETS)[number];

export interface AiReferralBreakdown {
  byPlatform: Array<{ platform: string; count: number }>;
  byApp: Array<{ app: string; inApp: boolean; count: number }>;
}

/** Label for visits opened in a normal browser rather than an in-app browser. */
export const NOT_IN_APP_LABEL = 'Browser';
/** Label for in-app browsers whose app is not known (iOS WebViews, unknown Android packages). */
export const UNKNOWN_APP_LABEL = 'Unknown app';

/** Folds grouped rows into the platform and app breakdowns. Pure, so it can be unit tested. */
export function summarizeAiReferralBreakdown(
  rows: Array<{ clientOs: string | null; inAppBrowser: boolean; inAppName: string | null; count: number }>
): AiReferralBreakdown {
  const platforms = new Map<string, number>();
  const apps = new Map<string, { app: string; inApp: boolean; count: number }>();
  for (const r of rows) {
    const platform = r.clientOs || 'unknown';
    platforms.set(platform, (platforms.get(platform) || 0) + r.count);
    const app = r.inAppBrowser ? r.inAppName || UNKNOWN_APP_LABEL : NOT_IN_APP_LABEL;
    const cur = apps.get(app) || { app, inApp: r.inAppBrowser, count: 0 };
    cur.count += r.count;
    apps.set(app, cur);
  }
  return {
    byPlatform: [...platforms.entries()].map(([platform, count]) => ({ platform, count })).sort((a, b) => b.count - a.count),
    byApp: [...apps.values()].sort((a, b) => b.count - a.count),
  };
}

export interface AiAgentModeRow {
  mode: string;
  count: number;
  vendors: Array<{ vendorId: string; count: number }>;
}

const AGENT_MODE_ORDER = ['training_crawl', 'search_index', 'user_fetch', 'browser_agent'];

/** Folds (mode, vendor) counts into one row per mode, in the order the modes are documented. */
export function summarizeAiAgentModes(rows: Array<{ agentMode: string | null; vendorId: string | null; count: number }>): AiAgentModeRow[] {
  const modes = new Map<string, AiAgentModeRow>();
  for (const r of rows) {
    if (!r.agentMode) continue;
    const m = modes.get(r.agentMode) || { mode: r.agentMode, count: 0, vendors: [] };
    m.count += r.count;
    m.vendors.push({ vendorId: r.vendorId || 'unknown', count: r.count });
    modes.set(r.agentMode, m);
  }
  const rank = (mode: string) => (AGENT_MODE_ORDER.indexOf(mode) + 1 || AGENT_MODE_ORDER.length + 1);
  return [...modes.values()]
    .map((m) => ({ ...m, vendors: m.vendors.sort((a, b) => b.count - a.count) }))
    .sort((a, b) => rank(a.mode) - rank(b.mode));
}

export interface SignedRequestSummary {
  /** Requests that carried a Web Bot Auth signature. */
  total: number;
  verified: number;
  /** Signature named a known agent but did not check out (invalid, expired, unknown key). */
  failed: number;
  /** Signed by an agent that is not in the known facts (not fetched). */
  unlisted: number;
  /** Unusable headers, or the directory could not be fetched. */
  other: number;
  byAgent: Array<{ agent: string; verified: number; failed: number; unlisted: number; other: number }>;
}

const FAILED_SIGNATURE = new Set(['invalid', 'expired', 'unknown_key', 'replayed']);

/** Folds (agent, status) counts into totals and one row per Signature-Agent. */
export function summarizeSignedRequests(rows: Array<{ signatureAgent: string | null; signatureStatus: string | null; count: number }>): SignedRequestSummary {
  const out: SignedRequestSummary = { total: 0, verified: 0, failed: 0, unlisted: 0, other: 0, byAgent: [] };
  const agents = new Map<string, SignedRequestSummary['byAgent'][number]>();
  for (const r of rows) {
    if (!r.signatureStatus) continue;
    const key: 'verified' | 'failed' | 'unlisted' | 'other' =
      r.signatureStatus === 'verified' ? 'verified' : FAILED_SIGNATURE.has(r.signatureStatus) ? 'failed' : r.signatureStatus === 'unlisted_agent' ? 'unlisted' : 'other';
    out.total += r.count;
    out[key] += r.count;
    const name = r.signatureAgent || 'unknown';
    const a = agents.get(name) || { agent: name, verified: 0, failed: 0, unlisted: 0, other: 0 };
    a[key] += r.count;
    agents.set(name, a);
  }
  const total = (a: SignedRequestSummary['byAgent'][number]) => a.verified + a.failed + a.unlisted + a.other;
  out.byAgent = [...agents.values()].sort((a, b) => total(b) - total(a)).slice(0, 10);
  return out;
}

/** Maps a stored actorType and referralType to one dashboard bucket. */
export function trafficMixBucket(actorType: string, referralType?: string | null): TrafficMixBucket {
  switch (actorType) {
    case 'ai_crawler':
    case 'ai_agent':
    case 'search_crawler':
    case 'automation_tool':
      return actorType;
    case 'human_browser':
      return referralType === 'ai_answer' ? 'human_from_ai' : 'human_other';
    default:
      return 'unknown';
  }
}

type EventRow = {
  id: string; siteId: string; idempotencyKey: string | null; timestamp: Date; path: string; method: string;
  actorType: string; actorName: string | null; activityType: string; verificationStatus: string; confidence: number;
  evidence: string | null; trafficCategory: string; botIdentifier: string | null; actorFamily: string | null;
  intent: string | null; verifiedOrigin: boolean; userAgent: string; ip: string | null; referer: string | null;
  statusCode: number; durationMs: number | null; clientHints: string | null; isDemo: boolean;
  referralType: string | null; referralSource: string | null; asn: number | null; networkType: string | null;
  scores: string | null;
  clientOs: string | null; clientBrowser: string | null; clientMobile: boolean | null;
  inAppBrowser: boolean; inAppName: string | null;
  vendorId: string | null; agentMode: string | null;
  signatureAgent: string | null; signatureStatus: string | null;
  edgeSource: string | null; ja4: string | null; ja3: string | null; h2Fingerprint: string | null;
  tlsVersion: string | null; alpn: string | null;
  integrationTier: number | null;
  modelName: string | null; modelTop: string | null; modelProbs: string | null; modelApplied: boolean | null; modelCalibrated: boolean | null; confidenceType: string | null;
};

function safeJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function toStoredEvent(e: EventRow): StoredEvent {
  return {
    id: e.id,
    siteId: e.siteId,
    idempotencyKey: e.idempotencyKey,
    timestamp: e.timestamp.toISOString(),
    path: e.path,
    method: e.method,
    actorType: e.actorType as ActorType,
    actorName: e.actorName,
    activityType: e.activityType as ActivityType,
    verificationStatus: e.verificationStatus as VerificationStatus,
    confidence: e.confidence,
    evidence: e.evidence,
    trafficCategory: e.trafficCategory as TrafficCategory,
    botIdentifier: e.botIdentifier,
    actorFamily: e.actorFamily as ActorFamily,
    intent: e.intent as TrafficIntent,
    verifiedOrigin: e.verifiedOrigin,
    userAgent: e.userAgent,
    ip: e.ip,
    referer: e.referer,
    statusCode: e.statusCode,
    durationMs: e.durationMs,
    clientHints: safeJson<Record<string, unknown>>(e.clientHints),
    isDemo: e.isDemo,
    referralType: e.referralType,
    referralSource: e.referralSource,
    asn: e.asn,
    networkType: e.networkType,
    scores: safeJson<Record<string, number>>(e.scores),
    clientOs: e.clientOs,
    clientBrowser: e.clientBrowser,
    clientMobile: e.clientMobile,
    inAppBrowser: e.inAppBrowser,
    inAppName: e.inAppName,
    vendorId: e.vendorId,
    agentMode: e.agentMode,
    signatureAgent: e.signatureAgent,
    signatureStatus: e.signatureStatus,
    edgeSource: e.edgeSource,
    ja4: e.ja4,
    ja3: e.ja3,
    h2Fingerprint: e.h2Fingerprint,
    tlsVersion: e.tlsVersion,
    alpn: e.alpn,
    integrationTier: e.integrationTier,
    modelName: e.modelName,
    modelTop: e.modelTop,
    modelProbs: safeJson<Record<string, number>>(e.modelProbs),
    modelApplied: e.modelApplied,
    modelCalibrated: e.modelCalibrated,
    confidenceType: e.confidenceType,
  };
}

export interface SiteRecord {
  id: string;
  name: string;
  domain: string;
  apiKey?: string; // Only present once in memory when newly created. Never persisted in DB
  keyHash?: string;
  isRevoked?: boolean;
  isDemo: boolean;
  createdAt: string;
}

interface CachedEntry<T> {
  value: T;
  expiresAt: number;
}

const SITE_CACHE_TTL_MS = 60 * 1000;

export class TrafficPulseDb {
  // Maps HMAC-SHA256(processKey, apiKey) to the stored keyHash (never stores plaintext keys).
  private static readonly cacheHmacKey = crypto.randomBytes(32);
  private static derivedKeyCache = new Map<string, string>();
  private static readonly SCRYPT_SALT_FALLBACK = 'trafficpulse-kdf-salt-v1';
  private static readonly PER_KEY_PREFIX = 'scrypt$';
  private siteByIdCache = new Map<string, CachedEntry<SiteRecord>>();
  private siteByKeyHashCache = new Map<string, CachedEntry<SiteRecord>>();

  private static getApiKeySalt(): string {
    const salt = process.env.API_KEY_SALT;
    if (salt) return salt;
    if (process.env.NODE_ENV === 'production') {
      throw new Error('API_KEY_SALT must be set in production.');
    }
    return TrafficPulseDb.SCRYPT_SALT_FALLBACK;
  }

  private static cacheKeyFor(apiKey: string): string {
    return crypto.createHmac('sha256', TrafficPulseDb.cacheHmacKey).update(apiKey.trim(), 'utf8').digest('hex');
  }

  private static rememberDerivation(cacheKey: string, storedHash: string): void {
    if (TrafficPulseDb.derivedKeyCache.size >= 1000) {
      const oldest = TrafficPulseDb.derivedKeyCache.keys().next().value;
      if (oldest !== undefined) TrafficPulseDb.derivedKeyCache.delete(oldest);
    }
    TrafficPulseDb.derivedKeyCache.set(cacheKey, storedHash);
  }

  /**
   * Generates a random API key for site authentication.
   */
  public static generateApiKey(): string {
    return `tp_live_${crypto.randomBytes(18).toString('hex')}`;
  }

  /**
   * Derives a 64-character hex key hash with scrypt using the deployment salt.
   * Used for legacy deterministic key hashes. New keys use hashApiKeyNewAsync.
   */
  public static hashApiKey(apiKey: string): string {
    const cleanKey = apiKey.trim();
    const cacheKey = TrafficPulseDb.cacheKeyFor(cleanKey);
    const cached = TrafficPulseDb.derivedKeyCache.get(cacheKey);
    if (cached && !cached.startsWith(TrafficPulseDb.PER_KEY_PREFIX)) {
      return cached;
    }
    const salt = TrafficPulseDb.getApiKeySalt();
    const derived = crypto.scryptSync(cleanKey, salt, 32).toString('hex');
    TrafficPulseDb.rememberDerivation(cacheKey, derived);
    return derived;
  }

  /**
   * Non-blocking scrypt derivation using the deployment salt for legacy key lookups.
   * Caller-supplied keys are not cached until they match a real site.
   */
  public static async hashApiKeyAsync(apiKey: string): Promise<string> {
    const salt = TrafficPulseDb.getApiKeySalt();
    return (await scryptAsync(apiKey.trim(), salt, 32)).toString('hex');
  }

  /**
   * Derives a salted scrypt hash with a unique random 16-byte salt per API key.
   */
  public static async hashApiKeyNewAsync(apiKey: string): Promise<string> {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = (await scryptAsync(apiKey.trim(), salt, 32)).toString('hex');
    return `${TrafficPulseDb.PER_KEY_PREFIX}${salt}$${derived}`;
  }

  private static async verifyPerKeyHashAsync(apiKey: string, storedHash: string): Promise<boolean> {
    if (!storedHash.startsWith(TrafficPulseDb.PER_KEY_PREFIX)) return false;
    const parts = storedHash.split('$');
    if (parts.length !== 3 || !parts[1] || !/^[0-9a-f]{64}$/.test(parts[2])) return false;
    const derived = await scryptAsync(apiKey.trim(), parts[1], 32);
    const expected = Buffer.from(parts[2], 'hex');
    return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
  }

  /** Returns true when this key is already verified and present in the hot cache. */
  public hasCachedApiKey(apiKey: string): boolean {
    const clean = apiKey.trim();
    if (!clean || clean.length > 128) return false;
    const hash = TrafficPulseDb.derivedKeyCache.get(TrafficPulseDb.cacheKeyFor(clean));
    if (!hash) return false;
    const cached = this.siteByKeyHashCache.get(hash);
    return !!cached && cached.expiresAt > Date.now() && !cached.value.isRevoked;
  }

  /** Removes a site from the in-memory lookup caches (for example after revocation). */
  public invalidateSiteCache(siteId: string): void {
    const existing = this.siteByIdCache.get(siteId);
    if (existing?.value.keyHash) {
      this.siteByKeyHashCache.delete(existing.value.keyHash);
    }
    this.siteByIdCache.delete(siteId);
  }

  private cacheSite(site: SiteRecord): void {
    const sanitized: SiteRecord = {
      ...site,
      apiKey: undefined, // Never cache raw keys.
    };
    const expiresAt = Date.now() + SITE_CACHE_TTL_MS;
    this.siteByIdCache.set(sanitized.id, { value: sanitized, expiresAt });
    if (sanitized.keyHash) {
      this.siteByKeyHashCache.set(sanitized.keyHash, { value: sanitized, expiresAt });
    }
  }

  /**
   * Retrieves or creates a site record and reports whether it was newly created.
   * New sites return the raw apiKey once and store only a per-key salted scrypt hash.
   */
  public async getOrCreateSiteWithStatus(
    domain: string,
    name?: string,
    isDemo = false
  ): Promise<{ site: SiteRecord; created: boolean }> {
    const cleanDomain = domain.trim().toLowerCase();
    const existing = await prisma.site.findUnique({
      where: { domain: cleanDomain },
    });

    if (existing) {
      const record: SiteRecord = {
        id: existing.id,
        name: existing.name,
        domain: existing.domain,
        apiKey: undefined, // Never expose persisted plaintext keys.
        keyHash: existing.keyHash,
        isRevoked: existing.isRevoked,
        isDemo: existing.isDemo,
        createdAt: existing.createdAt.toISOString(),
      };
      this.cacheSite(record);
      return { site: record, created: false };
    }

    const rawKey = TrafficPulseDb.generateApiKey();
    const keyHash = await TrafficPulseDb.hashApiKeyNewAsync(rawKey);

    try {
      const created = await prisma.site.create({
        data: {
          domain: cleanDomain,
          name: name || cleanDomain,
          apiKey: null, // Never persist raw API keys on disk (SEC-02).
          keyHash,
          isDemo,
        },
      });

      const record: SiteRecord = {
        id: created.id,
        name: created.name,
        domain: created.domain,
        apiKey: rawKey, // Returned once upon creation.
        keyHash: created.keyHash,
        isRevoked: created.isRevoked,
        isDemo: created.isDemo,
        createdAt: created.createdAt.toISOString(),
      };
      TrafficPulseDb.rememberDerivation(TrafficPulseDb.cacheKeyFor(rawKey), created.keyHash);
      this.cacheSite(record);
      return { site: record, created: true };
    } catch (err: unknown) {
      // Handle a concurrent site creation for the same domain.
      if ((err as { code?: string })?.code === 'P2002') {
        const raced = await prisma.site.findUnique({ where: { domain: cleanDomain } });
        if (raced) {
          const record: SiteRecord = {
            id: raced.id,
            name: raced.name,
            domain: raced.domain,
            apiKey: undefined,
            keyHash: raced.keyHash,
            isRevoked: raced.isRevoked,
            isDemo: raced.isDemo,
            createdAt: raced.createdAt.toISOString(),
          };
          this.cacheSite(record);
          return { site: record, created: false };
        }
      }
      throw err;
    }
  }

  /**
   * Retrieves or creates a site record in the persistent database.
   * If creating a new site, returns the raw apiKey once without persisting it.
   */
  public async getOrCreateSite(domain: string, name?: string, isDemo = false): Promise<SiteRecord> {
    const { site } = await this.getOrCreateSiteWithStatus(domain, name, isDemo);
    return site;
  }

  /**
   * Finds a site by its primary ID with in-memory TTL caching.
   */
  public async getSiteById(siteId: string): Promise<SiteRecord | null> {
    const cached = this.siteByIdCache.get(siteId);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value.isRevoked ? null : cached.value;
    }

    const site = await prisma.site.findUnique({
      where: { id: siteId },
    });
    if (!site || site.isRevoked) {
      this.invalidateSiteCache(siteId);
      return null;
    }

    const record: SiteRecord = {
      id: site.id,
      name: site.name,
      domain: site.domain,
      apiKey: undefined,
      keyHash: site.keyHash,
      isRevoked: site.isRevoked,
      isDemo: site.isDemo,
      createdAt: site.createdAt.toISOString(),
    };
    this.cacheSite(record);
    return record;
  }

  /**
   * Finds a site by its raw API key using scrypt verification.
   * When siteIdHint is provided, per-key salted hashes verify in O(1) against that row.
   */
  public async getSiteByApiKey(apiKey: string, siteIdHint?: string): Promise<SiteRecord | null> {
    const clean = apiKey.trim();
    if (!clean || clean.length > 128) return null;

    const cacheKey = TrafficPulseDb.cacheKeyFor(clean);
    const knownHash = TrafficPulseDb.derivedKeyCache.get(cacheKey);
    if (knownHash) {
      const cached = this.siteByKeyHashCache.get(knownHash);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.value.isRevoked ? null : cached.value;
      }
    }

    const wellFormed = API_KEY_FORMAT.test(clean);
    let site = null;

    // 1. O(1) path for per-key salted scrypt hashes when siteId is known.
    if (wellFormed && siteIdHint) {
      const hinted = await prisma.site.findUnique({ where: { id: siteIdHint } });
      if (hinted && !hinted.isRevoked && hinted.keyHash.startsWith(TrafficPulseDb.PER_KEY_PREFIX)) {
        if (await TrafficPulseDb.verifyPerKeyHashAsync(clean, hinted.keyHash)) {
          site = hinted;
        }
      }
    }

    // 2. Legacy deterministic hash or plaintext migration fallback.
    if (!site) {
      const legacyHash = wellFormed
        ? (knownHash && !knownHash.startsWith(TrafficPulseDb.PER_KEY_PREFIX)
            ? knownHash
            : await TrafficPulseDb.hashApiKeyAsync(clean))
        : '';
      site = await prisma.site.findFirst({
        where: {
          OR: [
            ...(legacyHash ? [{ keyHash: legacyHash }] : []),
            { apiKey: clean }, // Legacy migration fallback.
          ],
          isRevoked: false,
        },
      });
    }

    // 3. Fallback scan for per-key salted hashes when no siteIdHint was supplied.
    if (!site && wellFormed && !siteIdHint) {
      const saltedSites = await prisma.site.findMany({
        where: {
          keyHash: { startsWith: TrafficPulseDb.PER_KEY_PREFIX },
          isRevoked: false,
        },
        orderBy: { createdAt: 'desc' },
        take: 200,
      });
      for (const candidate of saltedSites) {
        if (await TrafficPulseDb.verifyPerKeyHashAsync(clean, candidate.keyHash)) {
          site = candidate;
          break;
        }
      }
    }

    if (!site) return null;

    // Cache the hashed key -> storedHash mapping only after a match.
    if (wellFormed && site.keyHash) {
      TrafficPulseDb.rememberDerivation(cacheKey, site.keyHash);
    }

    const record: SiteRecord = {
      id: site.id,
      name: site.name,
      domain: site.domain,
      apiKey: undefined,
      keyHash: site.keyHash,
      isRevoked: site.isRevoked,
      isDemo: site.isDemo,
      createdAt: site.createdAt.toISOString(),
    };
    this.cacheSite(record);
    return record;
  }

  /**
   * Lists registered sites, optionally filtering demo sites.
   * Strips raw API keys to avoid credential leakage.
   */
  public async listSites(includeDemo = true): Promise<SiteRecord[]> {
    const sites = await prisma.site.findMany({
      where: includeDemo ? undefined : { isDemo: false },
      orderBy: { createdAt: 'desc' },
    });
    return sites.map((s) => ({
      id: s.id,
      name: s.name,
      domain: s.domain,
      apiKey: undefined, // Never expose raw keys in listings.
      keyHash: s.keyHash,
      isRevoked: s.isRevoked,
      isDemo: s.isDemo,
      createdAt: s.createdAt.toISOString(),
    }));
  }

  /**
   * Prunes events older than the specified retention days (default 90 days).
   */
  public async pruneRetentionEvents(retentionDays = 90): Promise<{ count: number }> {
    if (retentionDays <= 0) return { count: 0 };
    const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
    const res = await prisma.event.deleteMany({
      where: {
        timestamp: { lt: cutoff },
      },
    });
    await prisma.session.deleteMany({ where: { lastSeen: { lt: cutoff } } });
    // Unreviewed items expire with the traffic. Approved and rejected items stay as labels.
    await prisma.reviewItem.deleteMany({ where: { lastSeen: { lt: cutoff }, status: { in: ['collecting', 'pending'] } } });
    return { count: res.count };
  }

  /**
   * Deletes all events, sessions, review items, and export cursor for a specific site.
   */
  public async deleteSiteEvents(siteId: string): Promise<{ count: number }> {
    const res = await prisma.event.deleteMany({
      where: { siteId },
    });
    await prisma.session.deleteMany({ where: { siteId } });
    await prisma.reviewItem.deleteMany({ where: { siteId } });
    await prisma.exportCursor.deleteMany({ where: { siteId } });
    return { count: res.count };
  }

  /**
   * Records an ingested event persistently with idempotency support.
   */
  /** Whether an event with this idempotency key is already stored for the site. */
  public async hasEvent(siteId: string, idempotencyKey: string): Promise<boolean> {
    const row = await prisma.event.findUnique({ where: { siteId_idempotencyKey: { siteId, idempotencyKey } }, select: { id: true } });
    return !!row;
  }

  public async recordEvent(event: Omit<StoredEvent, 'id'>): Promise<{ event: StoredEvent; isDuplicate: boolean }> {
    if (event.idempotencyKey) {
      const existing = await prisma.event.findUnique({
        where: {
          siteId_idempotencyKey: {
            siteId: event.siteId,
            idempotencyKey: event.idempotencyKey,
          },
        },
      });

      if (existing) {
        return {
          event: toStoredEvent(existing),
          isDuplicate: true,
        };
      }
    }

    let created;
    try {
      created = await prisma.event.create({
      data: {
        siteId: event.siteId,
        idempotencyKey: event.idempotencyKey || null,
        timestamp: new Date(event.timestamp),
        path: event.path,
        method: event.method,
        actorType: event.actorType,
        actorName: event.actorName || null,
        activityType: event.activityType,
        verificationStatus: event.verificationStatus,
        confidence: event.confidence,
        evidence: event.evidence || null,
        trafficCategory: event.trafficCategory,
        botIdentifier: event.botIdentifier || null,
        actorFamily: event.actorFamily || null,
        intent: event.intent || null,
        verifiedOrigin: event.verifiedOrigin,
        userAgent: event.userAgent,
        ip: event.ip || null,
        referer: event.referer || null,
        statusCode: event.statusCode,
        durationMs: event.durationMs ?? null,
        clientHints: event.clientHints ? JSON.stringify(event.clientHints) : null,
        isDemo: event.isDemo,
        referralType: event.referralType || null,
        referralSource: event.referralSource || null,
        asn: event.asn ?? null,
        networkType: event.networkType || null,
        scores: event.scores ? JSON.stringify(event.scores) : null,
        clientOs: event.clientOs || null,
        clientBrowser: event.clientBrowser || null,
        clientMobile: event.clientMobile ?? null,
        inAppBrowser: event.inAppBrowser ?? false,
        inAppName: event.inAppName || null,
        vendorId: event.vendorId || null,
        agentMode: event.agentMode || null,
        signatureAgent: event.signatureAgent || null,
        signatureStatus: event.signatureStatus || null,
        edgeSource: event.edgeSource || null,
        ja4: event.ja4 || null,
        ja3: event.ja3 || null,
        h2Fingerprint: event.h2Fingerprint || null,
        tlsVersion: event.tlsVersion || null,
        alpn: event.alpn || null,
        integrationTier: event.integrationTier ?? null,
        modelName: event.modelName ?? null,
        modelTop: event.modelTop ?? null,
        modelProbs: event.modelProbs ? JSON.stringify(event.modelProbs) : null,
        modelApplied: event.modelApplied ?? null,
        modelCalibrated: event.modelCalibrated ?? null,
        confidenceType: event.confidenceType === 'calibrated' ? 'calibrated' : null,
      },
      });
    } catch (err: unknown) {
      // Concurrent request with the same idempotency key won the race (unique violation).
      if (event.idempotencyKey && (err as { code?: string })?.code === 'P2002') {
        const winner = await prisma.event.findUnique({
          where: { siteId_idempotencyKey: { siteId: event.siteId, idempotencyKey: event.idempotencyKey } },
        });
        if (winner) {
          return {
            event: toStoredEvent(winner),
            isDuplicate: true,
          };
        }
      }
      throw err;
    }

    return {
      event: toStoredEvent(created),
      isDuplicate: false,
    };
  }

  /**
   * Computes executive overview metrics at database level within the active window (default 24h).
   */
  public async getOverview(siteId?: string, isDemo = false, windowHours = 24) {
    const startTime = new Date(Date.now() - windowHours * 3600 * 1000);
    const where: Record<string, unknown> = {
      isDemo,
      timestamp: { gte: startTime },
    };
    if (siteId) where.siteId = siteId;

    const grouped = await prisma.event.groupBy({
      by: ['trafficCategory'],
      where,
      _count: { id: true },
    });

    const counts: Record<TrafficCategory, number> = {
      human: 0,
      llm_training: 0,
      ai_agent: 0,
      search_engine: 0,
      generic_bot: 0,
    };

    let total = 0;
    for (const item of grouped) {
      const cat = item.trafficCategory as TrafficCategory;
      if (counts[cat] !== undefined) {
        counts[cat] = item._count.id;
        total += item._count.id;
      }
    }

    const aiTotal = counts.llm_training + counts.ai_agent;
    const aiSharePct = total > 0 ? Math.round((aiTotal / total) * 100) : 0;
    const humanSharePct = total > 0 ? Math.round((counts.human / total) * 100) : 0;

    const [mix, aiReferrals, aiReferralBreakdown, aiAgentModes, signedRequests, sessions, review] = await Promise.all([
      this.getTrafficMix(where),
      this.getAiReferrals(where),
      this.getAiReferralBreakdown(where),
      this.getAiAgentModes(where),
      this.getSignedRequests(where),
      getSessionOverview(siteId, isDemo, startTime),
      getReviewSummary(siteId, isDemo),
    ]);

    return {
      total,
      categories: counts,
      aiSharePct,
      humanSharePct,
      mix,
      aiReferrals,
      aiReferralsByPlatform: aiReferralBreakdown.byPlatform,
      aiReferralsByApp: aiReferralBreakdown.byApp,
      aiAgentModes,
      signedRequests,
      sessions,
      review,
      isDemo,
    };
  }

  /**
   * Counts events per dashboard bucket: AI crawlers, AI agents, search crawlers,
   * automation, humans from AI answers, other humans, and unknown.
   */
  public async getTrafficMix(where: Record<string, unknown>): Promise<Record<TrafficMixBucket, number>> {
    const grouped = await prisma.event.groupBy({
      by: ['actorType', 'referralType'],
      where,
      _count: { id: true },
    });
    const mix = Object.fromEntries(TRAFFIC_MIX_BUCKETS.map((b) => [b, 0])) as Record<TrafficMixBucket, number>;
    for (const g of grouped) {
      mix[trafficMixBucket(g.actorType, g.referralType)] += g._count.id;
    }
    return mix;
  }

  /** Humans who arrived from AI answers, broken down by source. */
  public async getAiReferrals(where: Record<string, unknown>): Promise<Array<{ source: string; count: number }>> {
    const grouped = await prisma.event.groupBy({
      by: ['referralSource'],
      where: { ...where, actorType: 'human_browser', referralType: 'ai_answer' },
      _count: { id: true },
    });
    return grouped
      .map((g) => ({ source: g.referralSource || 'unknown', count: g._count.id }))
      .sort((a, b) => b.count - a.count);
  }

  /**
   * Humans from AI answers by client platform and by how the page was opened:
   * a named app browser, an unnamed in-app browser, or a normal browser.
   */
  public async getAiReferralBreakdown(where: Record<string, unknown>): Promise<AiReferralBreakdown> {
    const grouped = await prisma.event.groupBy({
      by: ['clientOs', 'inAppBrowser', 'inAppName'],
      where: { ...where, actorType: 'human_browser', referralType: 'ai_answer' },
      _count: { id: true },
    });
    return summarizeAiReferralBreakdown(
      grouped.map((g) => ({ clientOs: g.clientOs, inAppBrowser: g.inAppBrowser, inAppName: g.inAppName, count: g._count.id }))
    );
  }

  /** Declared AI agents by mode with vendor counts. */
  public async getAiAgentModes(where: Record<string, unknown>): Promise<AiAgentModeRow[]> {
    const grouped = await prisma.event.groupBy({
      by: ['agentMode', 'vendorId'],
      where: { ...where, agentMode: { not: null } },
      _count: { id: true },
    });
    return summarizeAiAgentModes(grouped.map((g) => ({ agentMode: g.agentMode, vendorId: g.vendorId, count: g._count.id })));
  }

  /** Web Bot Auth outcomes by Signature-Agent. */
  public async getSignedRequests(where: Record<string, unknown>): Promise<SignedRequestSummary> {
    const grouped = await prisma.event.groupBy({
      by: ['signatureAgent', 'signatureStatus'],
      where: { ...where, signatureStatus: { not: null } },
      _count: { id: true },
    });
    return summarizeSignedRequests(grouped.map((g) => ({ signatureAgent: g.signatureAgent, signatureStatus: g.signatureStatus, count: g._count.id })));
  }

  /**
   * Computes top identified actors aggregated and bounded at the database level.
   * Share percentages use the full window total rather than the truncated group list.
   */
  public async getTopActors(siteId?: string, limit = 8, isDemo = false, windowHours = 24) {
    const startTime = new Date(Date.now() - windowHours * 3600 * 1000);
    const where: Record<string, unknown> = {
      isDemo,
      timestamp: { gte: startTime },
    };
    if (siteId) where.siteId = siteId;

    const [grouped, totalEvents] = await Promise.all([
      prisma.event.groupBy({
        by: ['botIdentifier', 'trafficCategory', 'verifiedOrigin'],
        where,
        _count: { id: true },
        orderBy: { _count: { id: 'desc' } },
        take: limit * 4,
      }),
      prisma.event.count({ where }),
    ]);

    const actorCounts = new Map<string, { count: number; category: TrafficCategory; verified: number }>();

    for (const item of grouped) {
      const cat = item.trafficCategory as TrafficCategory;
      const count = item._count.id;
      const name = item.botIdentifier || (cat === 'human' ? 'Organic Browsers' : 'Unidentified');
      const existing = actorCounts.get(name) ?? { count: 0, category: cat, verified: 0 };
      existing.count += count;
      if (item.verifiedOrigin) {
        existing.verified += count;
      }
      actorCounts.set(name, existing);
    }

    return [...actorCounts.entries()]
      .map(([name, data]) => ({
        name,
        count: data.count,
        category: data.category,
        verified: data.verified,
        share: totalEvents > 0 ? Math.round((data.count / totalEvents) * 1000) / 10 : 0,
      }))
      .sort((a, b) => b.count - a.count)
      .slice(0, limit);
  }

  /**
   * Computes top endpoints aggregated and bounded at the database level.
   */
  public async getTopEndpoints(siteId?: string, limit = 8, isDemo = false, windowHours = 24) {
    const startTime = new Date(Date.now() - windowHours * 3600 * 1000);
    const where: Record<string, unknown> = {
      isDemo,
      timestamp: { gte: startTime },
    };
    if (siteId) where.siteId = siteId;

    const grouped = await prisma.event.groupBy({
      by: ['path', 'trafficCategory'],
      where,
      _count: { id: true },
      orderBy: { _count: { id: 'desc' } },
      take: limit * 5,
    });

    const pathCounts = new Map<string, { total: number; ai: number; human: number }>();

    for (const item of grouped) {
      const p = item.path;
      const cat = item.trafficCategory as TrafficCategory;
      const count = item._count.id;
      const existing = pathCounts.get(p) ?? { total: 0, ai: 0, human: 0 };
      existing.total += count;
      if (cat === 'llm_training' || cat === 'ai_agent') {
        existing.ai += count;
      } else if (cat === 'human') {
        existing.human += count;
      }
      pathCounts.set(p, existing);
    }

    return [...pathCounts.entries()]
      .map(([path, stats]) => ({
        path,
        total: stats.total,
        aiRequests: stats.ai,
        humanRequests: stats.human,
        aiRatio: stats.total > 0 ? Math.round((stats.ai / stats.total) * 100) : 0,
      }))
      .sort((a, b) => b.total - a.total)
      .slice(0, limit);
  }

  /** Which integration tiers a site's events arrived through over the last windowDays. */
  public async getIntegrationTiers(siteId?: string, isDemo = false, windowDays = 7): Promise<IntegrationTierReport> {
    const where: Record<string, unknown> = { isDemo, timestamp: { gte: new Date(Date.now() - windowDays * 86_400_000) } };
    if (siteId) where.siteId = siteId;
    const groups = await prisma.event.groupBy({
      by: ['integrationTier'],
      where,
      _count: { _all: true },
      _max: { timestamp: true },
    });
    return buildTierReport(
      groups.map((g) => ({ tier: g.integrationTier, events: g._count._all, lastSeen: g._max.timestamp })),
      windowDays
    );
  }

  /** Time of the newest stored event for a site (used by the live stream to detect changes). */
  public async getLatestEventTime(siteId: string, isDemo = false): Promise<string | null> {
    const e = await prisma.event.findFirst({ where: { siteId, isDemo }, orderBy: { timestamp: 'desc' }, select: { timestamp: true, id: true } });
    return e ? `${e.timestamp.toISOString()}|${e.id}` : null;
  }

  /** Returns recent live events with pagination and index support. */
  public async getLiveEvents(siteId?: string, limit = 25, isDemo = false): Promise<StoredEvent[]> {
    const where: Record<string, unknown> = { isDemo };
    if (siteId) where.siteId = siteId;

    const events = await prisma.event.findMany({
      where,
      orderBy: { timestamp: 'desc' },
      take: limit,
    });

    return events.map(toStoredEvent);
  }

  /**
   * Generates UTC date-hour buckets for timeseries charts using database groupBy
   * queries per hour so counts never truncate at a row limit on SQLite or PostgreSQL.
   */
  public async getTimeseries(siteId?: string, isDemo = false) {
    const windowHours = 12;
    const currentHour = new Date();
    currentHour.setUTCMinutes(0, 0, 0);
    const currentHourMs = currentHour.getTime();

    const hours = Array.from({ length: windowHours }, (_, idx) => {
      const start = new Date(currentHourMs - (windowHours - 1 - idx) * 3600 * 1000);
      const end = new Date(start.getTime() + 3600 * 1000);
      return { start, end };
    });

    const baseWhere: Record<string, unknown> = { isDemo };
    if (siteId) baseWhere.siteId = siteId;

    const groupedByHour = await Promise.all(
      hours.map(({ start, end }) =>
        prisma.event.groupBy({
          by: ['trafficCategory'],
          where: {
            ...baseWhere,
            timestamp: { gte: start, lt: end },
          },
          _count: { id: true },
        })
      )
    );

    return hours.map(({ start }, idx) => {
      const counts: Record<TrafficCategory, number> = {
        human: 0,
        ai_agent: 0,
        llm_training: 0,
        search_engine: 0,
        generic_bot: 0,
      };
      for (const row of groupedByHour[idx]) {
        const cat = row.trafficCategory as TrafficCategory;
        if (Object.prototype.hasOwnProperty.call(counts, cat)) {
          counts[cat] += row._count.id;
        }
      }
      return {
        time: `${start.getUTCHours().toString().padStart(2, '0')}:00 UTC`,
        isoTimestamp: start.toISOString(),
        ...counts,
      };
    });
  }
}

export const dbStore = new TrafficPulseDb();
