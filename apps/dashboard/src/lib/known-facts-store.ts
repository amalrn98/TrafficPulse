import { KnownFacts, combineFactInputs, parseKnownFact } from '@trafficpulse/classifier';
import { prisma } from './prisma';
import { logger } from './logger';

/**
 * Holds the classifier's current known-facts snapshot: the bundled defaults plus every
 * enabled row of the KnownFact table. Rows are re-read on an interval, so facts added
 * through the admin API (or, later, the review queue) apply without a release.
 *
 * Reads never wait on the database except the very first one. If a refresh fails, the
 * previous snapshot stays in use.
 */
export class KnownFactsStore {
  private snapshot: KnownFacts = KnownFacts.defaults();
  private loadedAt = 0;
  private loading: Promise<void> | null = null;
  private generation = 0;
  private factCount = 0;
  private invalidRows = 0;

  constructor(private readonly refreshMs: number = Number(process.env.KNOWN_FACTS_REFRESH_SEC || 60) * 1000) {}

  /** Current snapshot. Triggers a background refresh when it is older than the interval. */
  async get(): Promise<KnownFacts> {
    if (this.loadedAt === 0) {
      await this.refresh();
    } else if (Date.now() - this.loadedAt > this.refreshMs) {
      void this.refresh();
    }
    return this.snapshot;
  }

  /** Forces the next get() to reload (used after the admin API changes a fact). */
  async reloadNow(): Promise<void> {
    if (this.loading) await this.loading;
    await this.refresh();
  }

  stats() {
    return { facts: this.factCount, invalidRows: this.invalidRows, loadedAt: this.loadedAt ? new Date(this.loadedAt).toISOString() : null };
  }

  private refresh(): Promise<void> {
    if (this.loading) return this.loading;
    const gen = ++this.generation;
    const run = (async () => {
      try {
        const rows = await prisma.knownFact.findMany({ where: { enabled: true }, orderBy: { updatedAt: 'asc' }, take: 50_000 });
        const inputs = [];
        let invalid = 0;
        for (const row of rows) {
          const parsed = parseKnownFact({ kind: row.kind, value: row.value, data: row.data, source: row.source });
          if (parsed.ok) inputs.push(parsed.input);
          else invalid++;
        }
        this.snapshot = KnownFacts.defaults().merge(combineFactInputs(inputs));
        this.factCount = inputs.length;
        this.invalidRows = invalid;
        if (invalid > 0) logger.warn('Known facts: skipped invalid rows', { invalid });
      } catch (err) {
        logger.warn('Known facts refresh failed; keeping the previous snapshot', {
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        this.loadedAt = Date.now();
        if (this.generation === gen) this.loading = null;
      }
    })();
    this.loading = run;
    return run;
  }
}

const globalForFacts = globalThis as unknown as { __tpKnownFacts?: KnownFactsStore };
export const knownFactsStore = globalForFacts.__tpKnownFacts ?? new KnownFactsStore();
if (process.env.NODE_ENV !== 'production') globalForFacts.__tpKnownFacts = knownFactsStore;
