const { fork } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const os = require('node:os');
const readline = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');
const { PrismaClient } = require('@prisma/client');
const Redis = require('ioredis');
const { request } = require('./demo');
const { seed } = require('./seed');

const terminal = new Set(['COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED']);

function launch(entry, env, readyEvent) {
  const child = fork('dist/' + entry + '.js', [], {
    env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true,
  });
  const workByAction = new Map();
  let peakRss = 0;
  const ready = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(entry + ' startup timed out')), 60_000);
    timeout.unref();
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timeout);
      reject(new Error(entry + ' process exited with code ' + code));
    });
    const output = readline.createInterface({ input: child.stdout });
    child.stderr.resume();
    output.on('line', (line) => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (event.event === readyEvent) {
        clearTimeout(timeout);
        resolve(event);
      }
      if (event.event === 'batch_committed') {
        workByAction.set(event.actionId, (workByAction.get(event.actionId) ?? 0) + 1);
      }
      if (event.rssBytes) peakRss = Math.max(peakRss, event.rssBytes);
    });
  });
  const closed = new Promise((resolve) => child.once('close', resolve));
  return {
    ready, workByAction, peakRss: () => peakRss,
    async stop() {
      if (child.connected) child.send('shutdown', () => {});
      const timer = setTimeout(() => child.kill(), 5000).unref();
      await closed;
      clearTimeout(timer);
    },
  };
}

function options(args) {
  const values = { sizes: [2000, 10000], workers: [1, 2], samples: [1] };
  for (const arg of args) {
    const parsed = /^--(sizes|workers|samples)=([0-9]+(?:,[0-9]+)*)$/.exec(arg);
    if (!parsed) throw new Error('Use --sizes=2000,10000 --workers=1,2 --samples=1');
    values[parsed[1]] = parsed[2].split(',').map(Number);
  }
  if (values.sizes.some((n) => n < 1 || n > 100000)
      || values.workers.some((n) => n < 1 || n > 8) || values.samples.length !== 1
      || values.samples[0] < 1 || values.samples[0] > 10) throw new Error('Benchmark arguments out of range');
  return values;
}

function elapsed(start, end) {
  return new Date(end).getTime() - new Date(start).getTime();
}

async function sample(db, base, account, size) {
  await seed(db, account, size);
  const payload = { entity: 'contact', action: 'update', selection: { filter: { status: 'ACTIVE' } },
    changes: { name: 'Benchmarked Synthetic Contact', age: 44, status: 'INACTIVE' } };
  const started = performance.now();
  const action = await request(base, '/bulk-actions', account, {
    method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID() },
    body: JSON.stringify(payload),
  }, 202);
  const createMs = performance.now() - started;
  const path = '/bulk-actions/' + action.id;
  const latencies = [];
  const deadline = Date.now() + 180_000;
  let summary;
  do {
    if (Date.now() > deadline) throw new Error('Action benchmark timed out. Check worker and quota settings.');
    const start = performance.now();
    summary = await request(base, path + '/stats', account);
    latencies.push(performance.now() - start);
    if (!terminal.has(summary.status)) await delay(25);
  } while (!terminal.has(summary.status));
  const observedMs = performance.now() - started;
  const inRunPolls = latencies.length;
  while (latencies.length < 40) {
    const start = performance.now();
    await request(base, path + '/stats', account);
    latencies.push(performance.now() - start);
  }
  latencies.sort((a, b) => a - b);
  const detail = await request(base, path, account);
  const contacts = await db.contact.count({
    where: { accountId: account, status: 'INACTIVE', name: 'Benchmarked Synthetic Contact', age: 44 },
  });
  const successes = await db.actionItem.count({ where: { actionId: action.id, status: 'SUCCESS' } });
  const batches = await db.workBatch.count({ where: { actionId: action.id, ordinal: { gt: 0 } } });
  if (summary.status !== 'COMPLETED' || summary.total !== size || summary.processed !== size
      || summary.success !== size || summary.failed || summary.skipped || summary.remaining
      || contacts !== size || successes !== size) throw new Error('Benchmark reconciliation failed');
  const endToEndMs = elapsed(detail.createdAt, detail.finishedAt);
  const preparationMs = elapsed(detail.startedAt, detail.preparedAt);
  const processingMs = elapsed(detail.preparedAt, detail.finishedAt);
  return {
    actionId: action.id, size, batches, createMs: +createMs.toFixed(2),
    endToEndMs, observedMs: +observedMs.toFixed(2), preparationMs, processingMs,
    entitiesPerMinute: Math.round(size * 60_000 / Math.max(1, endToEndMs)),
    statsP95Ms: +latencies[Math.ceil(latencies.length * 0.95) - 1].toFixed(2),
    statsPolls: latencies.length, inRunPolls, failed: summary.failed, skipped: summary.skipped,
  };
}

async function cleanQueue(redis, prefix) {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', prefix + ':*', 'COUNT', 128);
    if (keys.length) await redis.unlink(...keys);
    cursor = next;
  } while (cursor !== '0');
}

async function main() {
  const arguments_ = options(process.argv.slice(2));
  if (!process.env.DATABASE_URL || !process.env.REDIS_URL) {
    throw new Error('Set DATABASE_URL and REDIS_URL to dedicated, migrated benchmark services');
  }
  const cap = Number(process.env.RATE_LIMIT ?? 10000);
  const windowMs = Number(process.env.RATE_WINDOW_MS ?? 60000);
  if (Math.max(...arguments_.sizes) > cap) {
    throw new Error('Choose size <= RATE_LIMIT, or explicitly raise RATE_LIMIT in isolated benchmark services');
  }
  const db = new PrismaClient();
  const redis = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: 1, lazyConnect: true });
  redis.on('error', () => {});
  try {
    await redis.connect();
    const dbVersion = await db.$queryRaw`SELECT current_setting('server_version') AS version`;
    const brokerInfo = await redis.info('server');
    console.log(JSON.stringify({
      kind: 'environment', os: os.platform() + ' ' + os.release(), node: process.version, cpu: os.cpus()[0].model,
      logicalCpus: os.cpus().length, ramGiB: +(os.totalmem() / 2 ** 30).toFixed(1), postgres: dbVersion[0].version,
      redis: /^redis_version:(\S+)/m.exec(brokerInfo)?.[1],
      batchSize: Number(process.env.BATCH_SIZE ?? 500), workerConcurrency: Number(process.env.WORKER_CONCURRENCY ?? 4),
      dispatchIntervalMs: Number(process.env.DISPATCH_INTERVAL_MS ?? 500), rateLimit: cap, rateWindowMs: windowMs,
    }));
    for (const workers of arguments_.workers) {
      const prefix = 'bench-' + randomUUID();
      const env = { ...process.env, QUEUE_PREFIX: prefix, HOST: '127.0.0.1', PORT: '0', NODE_ENV: 'production' };
      const api = launch('api', env, 'api_ready');
      const consumers = [];
      const accounts = [];
      try {
        const { port } = await api.ready;
        consumers.push(...Array.from({ length: workers }, () => launch('worker', env, 'worker_ready')));
        await Promise.all(consumers.map((worker) => worker.ready));
        for (const size of arguments_.sizes) {
          for (let run = 1; run <= arguments_.samples[0]; run++) {
            const account = randomUUID();
            accounts.push(account);
            const result = await sample(db, 'http://127.0.0.1:' + port, account, size);
            const workerBatches = consumers.map((worker) => worker.workByAction.get(result.actionId) ?? 0);
            const peakWorkerRssMiB = consumers.map((worker) => +(worker.peakRss() / 2 ** 20).toFixed(1));
            console.log(JSON.stringify({ kind: 'result', workers, run, ...result, workerBatches, peakWorkerRssMiB }));
          }
        }
      } finally {
        await Promise.all([api.stop(), ...consumers.map((worker) => worker.stop())]);
        await db.account.deleteMany({ where: { id: { in: accounts } } });
        await cleanQueue(redis, prefix);
      }
    }
  } finally {
    redis.disconnect();
    await db.$disconnect();
  }
}

main().catch((error) => {
  console.error('Benchmark failed:', error.code ?? error.message);
  process.exitCode = 1;
});
