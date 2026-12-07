import { PrismaClient } from '@prisma/client';
import { ConnectionOptions, Queue, Worker } from 'bullmq';
import { setTimeout as delay } from 'node:timers/promises';
import { log } from './config';
import { buildRegistry } from './contact';
import { safeErrorCode, settings, WorkEngine } from './work';

function connection(maxRetriesPerRequest: number | null): ConnectionOptions {
  const url = new URL(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379');
  if (!['redis:', 'rediss:'].includes(url.protocol)) throw new Error('Invalid Redis URL protocol');
  const db = url.pathname === '/' || !url.pathname ? 0 : Number(url.pathname.slice(1));
  if (!Number.isSafeInteger(db) || db < 0) throw new Error('Invalid Redis database');
  return {
    host: url.hostname,
    port: Number(url.port || 6379),
    username: url.username ? decodeURIComponent(url.username) : undefined,
    password: url.password ? decodeURIComponent(url.password) : undefined,
    db, maxRetriesPerRequest,
    ...(url.protocol === 'rediss:' ? { tls: { servername: url.hostname } } : {}),
  };
}

async function main() {
  const testMode = process.env.NODE_ENV === 'test';
  const db = new PrismaClient();
  const engine = new WorkEngine(db, buildRegistry());
  const prefix = process.env.QUEUE_PREFIX ?? 'shipmnts';
  const queue = new Queue<{ workId: string }>('bulk-actions', {
    connection: connection(1), prefix,
    defaultJobOptions: { removeOnComplete: true, removeOnFail: true },
  });
  const worker = new Worker<{ workId: string }>('bulk-actions', (job) => engine.process(job.data.workId), {
    connection: connection(null), prefix, concurrency: settings.concurrency,
    ...(testMode ? { stalledInterval: 500, lockDuration: 1500 } : {}),
  });
  queue.on('error', () => log('queue_error'));
  worker.on('error', () => log('worker_queue_error'));
  worker.on('failed', (job, error) => log('queue_job_failed', { jobId: job?.id, code: safeErrorCode(error) }));
  worker.on('stalled', (jobId) => log('queue_job_stalled', { jobId }));
  const stop = new AbortController();
  let shutdownTimer: NodeJS.Timeout | undefined;
  const shutdown = () => {
    if (stop.signal.aborted) return;
    log('worker_stopping');
    stop.abort();
    shutdownTimer = setTimeout(() => process.exit(1), 20000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  process.on('message', (message) => {
    if (message === 'shutdown' && process.send) shutdown();
  });
  void worker.waitUntilReady().then(() => log('worker_ready')).catch(() => log('queue_connect_failed'));
  try {
    while (!stop.signal.aborted) {
      let ids: string[] = [];
      try {
        ids = await engine.dueWork();
        if (ids.length) {
          await queue.addBulk(ids.map((workId) => ({
            name: 'execute', data: { workId }, opts: { jobId: 'work-' + workId },
          })));
        }
      } catch (error) {
        log('dispatch_error', { code: safeErrorCode(error) });
        if (ids.length) await engine.dispatchFailed(ids).catch(() => log('dispatch_rearm_error'));
      }
      await delay(settings.dispatchInterval, undefined, { signal: stop.signal }).catch(() => undefined);
    }
  } finally {
    await worker.close();
    await queue.close();
    await db.$disconnect();
    if (shutdownTimer) clearTimeout(shutdownTimer);
    log('worker_stopped');
    if (process.connected) process.disconnect();
  }
}

main().catch(() => {
  log('worker_start_failed');
  process.exit(1);
});
