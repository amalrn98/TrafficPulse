/**
 * Starts the ingest worker (INGEST_WORKER=true with INGEST_MODE=queue and REDIS_URL) when
 * the Node.js server boots. Any server process can run it; run it in the web process for a
 * small setup, or in dedicated processes (INGEST_WORKER=true on those only) to scale.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  if (process.env.EXPORT_WORKER === 'true') {
    // Warehouse export to object storage (DEC-043). Run it in one process only.
    const { s3FromEnv, startExportWorker } = await import('./lib/export');
    const cfg = s3FromEnv();
    if (cfg) startExportWorker(cfg);
  }
  if (process.env.ALERT_WORKER === 'true') {
    // Alert rules (DEC-044). Run it in one process only, or each process sends its own messages.
    const { startAlertWorker } = await import('./lib/alerts');
    startAlertWorker();
  }
  if (process.env.SESSION_SWEEP !== 'false') {
    // Judges quiet sessions again for evidence that needs a delay (no sensor beacon, DEC-046)
    const { startSessionSweep } = await import('./lib/sessions');
    startSessionSweep();
  }
  if (process.env.INGEST_WORKER !== 'true') return;
  const { getQueue } = await import('./lib/queue');
  const { processEvent } = await import('./lib/pipeline');
  const queue = getQueue();
  if (!queue) return;
  queue.start(async (job) => {
    await processEvent(job);
  });
  const stop = () => {
    queue.stop().finally(() => process.exit(0));
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
