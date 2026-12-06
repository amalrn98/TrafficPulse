/**
 * Integration tiers (README "Integration tiers"). The tier is recorded on each event when it
 * is ingested, so the dashboard can say which tiers a site actually uses and readers know
 * how much to trust its numbers.
 *
 * - Tier 1: browser sensor. The event came without an API key (a page beacon).
 * - Tier 2: server integration (middleware, Worker). The event came with an API key.
 * - Tier 3: a server integration that also forwarded an edge TLS fingerprint (JA4 or JA3).
 *   TLS version or ALPN alone does not count: every CDN plan reports those, and they do not
 *   identify a client.
 */
export type IntegrationTier = 1 | 2 | 3;

export function integrationTierFor(keyed: boolean, edge?: { ja4?: string; ja3?: string } | null): IntegrationTier {
  if (!keyed) return 1;
  return edge?.ja4 || edge?.ja3 ? 3 : 2;
}

export interface TierUsage {
  tier: IntegrationTier;
  events: number;
  lastSeen: string | null;
}

export interface IntegrationTierReport {
  windowDays: number;
  tiers: TierUsage[];
  /** Events stored before tiers were recorded, or without a tier. */
  unrecorded: number;
  /** Tiers with at least one event in the window, ascending. */
  activeTiers: IntegrationTier[];
  /** The highest active tier, or null when no event has a tier. */
  strongestTier: IntegrationTier | null;
}

export function buildTierReport(
  rows: Array<{ tier: number | null; events: number; lastSeen: Date | string | null }>,
  windowDays: number
): IntegrationTierReport {
  const byTier = new Map<IntegrationTier, TierUsage>();
  for (const t of [1, 2, 3] as IntegrationTier[]) byTier.set(t, { tier: t, events: 0, lastSeen: null });
  let unrecorded = 0;
  for (const r of rows) {
    if (r.tier === 1 || r.tier === 2 || r.tier === 3) {
      const u = byTier.get(r.tier)!;
      u.events += r.events;
      const ls = r.lastSeen ? new Date(r.lastSeen).toISOString() : null;
      if (ls && (!u.lastSeen || ls > u.lastSeen)) u.lastSeen = ls;
    } else {
      unrecorded += r.events;
    }
  }
  const tiers = [...byTier.values()];
  const activeTiers = tiers.filter((t) => t.events > 0).map((t) => t.tier);
  return {
    windowDays,
    tiers,
    unrecorded,
    activeTiers,
    strongestTier: activeTiers.length ? activeTiers[activeTiers.length - 1] : null,
  };
}
