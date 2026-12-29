/**
 * Start background workers when the Node.js server starts.
 * Skip execution during the production build phase.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  if (process.env.NEXT_PHASE === 'phase-production-build') return;

  const stoppers: Array<() => void | Promise<void>> = [];

  if (process.env.EXPORT_WORKER === 'true') {
    const { s3FromEnv, startExportWorker } = await import('./lib/export');
    const cfg = s3FromEnv();
    if (cfg) stoppers.push(startExportWorker(cfg));
  }
  if (process.env.ALERT_WORKER === 'true') {
    const { startAlertWorker } = await import('./lib/alerts');
    stoppers.push(startAlertWorker());
  }
  if (process.env.SESSION_SWEEP !== 'false') {
    const { startSessionSweep } = await import('./lib/sessions');
    stoppers.push(startSessionSweep());
  }
  if (process.env.INGEST_WORKER === 'true') {
    const { getQueue } = await import('./lib/queue');
    const { processEvent } = await import('./lib/pipeline');
    const queue = getQueue();
    if (queue) {
      queue.start(async (job) => {
        await processEvent(job);
      });
      stoppers.push(() => queue.stop());
    }
  }

  if (stoppers.length === 0) return;

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await Promise.allSettled(stoppers.map((fn) => Promise.resolve().then(fn)));
    const { prisma } = await import('./lib/prisma');
    await prisma.$disconnect().catch(() => {});
    process.exit(0);
  };
  process.once('SIGTERM', () => {
    void stop();
  });
  process.once('SIGINT', () => {
    void stop();
  });
}
