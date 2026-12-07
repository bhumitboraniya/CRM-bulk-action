const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const { createConnection, createServer } = require('node:net');
const { setTimeout: pause } = require('node:timers/promises');
const { StringDecoder } = require('node:string_decoder');
const { parseEnv } = require('node:util');
const { Prisma, PrismaClient } = require('@prisma/client');
const Redis = require('ioredis');
const { z } = require('zod');

jest.setTimeout(90_000);

const terminal = new Set(['COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED']);
const accounts = [];
const workers = [];
const prefix = `integration-${randomUUID()}`;
let env;
let prisma;
let redis;
let api;
let baseUrl;

function start(entry, overrides = {}) {
  const child = spawn(process.execPath, [`dist/${entry}.js`], {
    env: { ...env, ...overrides },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  });
  const task = { child, entry, events: [], lines: [], exit: undefined };
  for (const stream of [child.stdout, child.stderr]) {
    const decoder = new StringDecoder('utf8');
    let pending = '';
    stream.on('data', (chunk) => {
      const lines = (pending + decoder.write(chunk)).split(/\r?\n/);
      pending = lines.pop();
      for (const line of lines) {
        task.lines.push(line);
        if (task.lines.length > 100) task.lines.shift();
        try {
          task.events.push(JSON.parse(line));
        } catch {
          // Framework boot messages can be plain text.
        }
      }
    });
  }
  task.closed = new Promise((resolve) => {
    child.once('error', (error) => { task.spawnError = error; });
    child.once('close', (code, signal) => {
      task.exit = { code, signal };
      resolve(task.exit);
    });
  });
  return task;
}

async function stop(task) {
  if (!task) return;
  if (task.child.connected) task.child.send('shutdown', () => {});
  const force = setTimeout(() => {
    if (!task.exit && !task.spawnError) task.child.kill();
  }, 5000).unref();
  await task.closed;
  clearTimeout(force);
}

async function eventually(description, read, matches, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  let last;
  do {
    last = await read();
    if (matches(last)) return last;
    await pause(40);
  } while (Date.now() < deadline);
  throw new Error(`${description}. Last observation: ${JSON.stringify(last)}`);
}

function event(task, name, actionId) {
  return task.events.find((entry) => (entry.event ?? entry.msg) === name &&
    (!actionId || entry.actionId === actionId));
}

async function startWorker(overrides = {}) {
  const task = start('worker', overrides);
  workers.push(task);
  await eventually('Worker never reported readiness', () => {
    if (task.exit || task.spawnError) {
      throw new Error(`Worker startup failed: ${task.lines.slice(-8).join('\n')}`);
    }
    return event(task, 'worker_ready');
  }, Boolean, 40_000);
  return task;
}

async function stopWorkers() {
  await Promise.all(workers.splice(0).map(stop));
}

async function request(account, path, { method = 'GET', body, key } = {}) {
  const headers = {};
  if (account) headers['x-account-id'] = account;
  if (body) headers['content-type'] = 'application/json';
  if (key) headers['idempotency-key'] = key;
  const response = await fetch(`${baseUrl}${path}`, {
    method, headers, body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(5_000),
  });
  return { status: response.status, body: await response.json() };
}

async function fixture(contactEmailAddresses) {
  const account = randomUUID();
  accounts.push(account);
  await prisma.$executeRaw`INSERT INTO accounts (id, name) VALUES (${account}::uuid, 'Integration fixture')`;
  const ids = contactEmailAddresses.map(() => randomUUID()).sort();
  for (const [index, email] of contactEmailAddresses.entries()) {
    const age = 20 + index;
    await prisma.$executeRaw`
      INSERT INTO contacts (id, account_id, name, email, age, status)
      VALUES (${ids[index]}::uuid, ${account}::uuid, 'Before update', ${email}, ${age}, 'ACTIVE')`;
  }
  return { account, ids };
}

function contact(account, id) {
  return prisma.$queryRaw`
    SELECT id, account_id AS "accountId", name, email, age, status
    FROM contacts WHERE account_id = ${account}::uuid AND id = ${id}::uuid`.then(([row]) => row);
}

function reservations(account) {
  return prisma.$queryRaw`
    SELECT id, admitted_at AS "admittedAt", weight FROM rate_reservations
    WHERE account_id = ${account}::uuid ORDER BY admitted_at`;
}

async function removeTestQueueState() {
  const keysToDelete = [];
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', `${prefix}:*`, 'COUNT', '100');
    keysToDelete.push(...keys);
    cursor = next;
  } while (cursor !== '0');
  if (keysToDelete.length) await redis.unlink(...keysToDelete);
  return keysToDelete.length;
}

function payload(selection, options = {}) {
  return { entity: 'contact', action: 'update', selection, changes: { name: 'Updated contact' }, ...options };
}

async function create(account, body, key) {
  const response = await request(account, '/bulk-actions', { method: 'POST', body, key });
  expect(response.status).toBe(202);
  expect(response.body.id).toMatch(/^[0-9a-f-]{36}$/i);
  return response.body;
}

async function stats(account, id) {
  const response = await request(account, `/bulk-actions/${id}/stats`);
  expect(response.status).toBe(200);
  return response.body;
}

function complete(account, id) {
  return eventually('Action did not reach terminal state', () => stats(account, id), (value) => terminal.has(value.status));
}

function assertCounts(summary, { total, success, failed, skipped }) {
  expect(summary).toMatchObject({ total, success, failed, skipped, processed: success + failed + skipped,
    remaining: total - success - failed - skipped });
  expect(summary.progress).toBe(100);
}

async function logs(account, id, parameters = {}) {
  const response = await request(account, `/bulk-actions/${id}/logs?${new URLSearchParams(parameters)}`);
  expect(response.status).toBe(200);
  return response.body;
}

beforeAll(async () => {
  let localEnv = {};
  try {
    localEnv = parseEnv(readFileSync('.env', 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const suppliedEnv = { ...localEnv, ...process.env };
  if (!suppliedEnv.DATABASE_URL || !suppliedEnv.REDIS_URL) {
    throw new Error('Set DATABASE_URL and REDIS_URL to dedicated test services and apply the migrations before running integration tests.');
  }
  env = {
    ...suppliedEnv,
    NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', QUEUE_PREFIX: prefix,
    BATCH_SIZE: '2', RATE_LIMIT: '10000', RATE_WINDOW_MS: '60000',
    DISPATCH_INTERVAL_MS: '75', WORKER_CONCURRENCY: '2', WORK_LEASE_MS: '1200', REDISPATCH_MS: '300',
    WORK_MAX_ATTEMPTS: '4', RETRY_BASE_MS: '100',
    TEST_WORKER_CRASH: '', TEST_FAIL_BATCH: '', TEST_BATCH_DELAY_MS: '0',
  };
  prisma = new PrismaClient({ datasourceUrl: env.DATABASE_URL });
  await prisma.$connect();
  redis = new Redis(env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1, retryStrategy: () => null });
  await redis.connect();
  api = start('api');
  const { port } = await eventually('API never reported readiness', () => {
    if (api.exit || api.spawnError) {
      throw new Error(`API startup failed: ${api.lines.slice(-8).join('\n')}`);
    }
    return event(api, 'api_ready');
  }, Boolean, 40_000);
  baseUrl = `http://127.0.0.1:${port}`;
  const health = await request(undefined, '/health');
  expect(health.status).toBe(200);
  expect(health.body).toMatchObject({ status: 'ok' });
});

beforeEach(() => startWorker());
afterEach(stopWorkers);

afterAll(async () => {
  await stopWorkers();
  await stop(api);
  if (redis) {
    try {
      if (redis.status === 'ready') await removeTestQueueState();
    } finally {
      redis.disconnect();
    }
  }
  if (prisma) {
    try {
      for (const account of accounts) {
        await prisma.$executeRaw`DELETE FROM bulk_actions WHERE account_id = ${account}::uuid`;
        await prisma.$executeRaw`DELETE FROM contacts WHERE account_id = ${account}::uuid`;
        await prisma.$executeRaw`DELETE FROM accounts WHERE id = ${account}::uuid`;
      }
    } finally {
      await prisma.$disconnect();
    }
  }
});

test('validates create and listing inputs, isolates account reads, and reconciles zero targets', async () => {
  const { account } = await fixture(['empty@example.test']);
  const foreign = (await fixture([])).account;
  const valid = payload({ filter: { minAge: 100 } });
  const missingHeader = await request(undefined, '/bulk-actions');
  expect([400, 401]).toContain(missingHeader.status);
  const invalidBodies = [
    payload({ ids: ['invalid-id'] }),
    payload({ ids: [randomUUID()], filter: {} }),
    payload({ filter: { minAge: 40, maxAge: 20 } }),
    payload({ filter: { unsupported: 'ACTIVE' } }),
    payload({ filter: {} }, { changes: {} }),
    payload({ filter: {} }, { changes: { age: -1 } }),
    payload({ filter: {} }, { changes: { age: '40' } }),
    payload({ filter: {} }, { changes: { email: 'invalid email' } }),
    payload({ filter: {} }, { changes: { name: 'Embedded\u0000NUL' } }),
    payload({ filter: {} }, { changes: { name: 'Unpaired\ud800' } }),
    payload({ filter: {} }, { changes: { accountId: foreign } }),
    payload({ filter: {} }, { scheduledAt: '2030-11-22T23:15:00' }),
    payload({ filter: {} }, { scheduledAt: '2030-11-22T23:15:00.1234Z' }),
  ];
  for (const body of invalidBodies) {
    expect((await request(account, '/bulk-actions', { method: 'POST', body })).status).toBe(400);
  }
  expect((await request(account, '/bulk-actions?limit=0')).status).toBe(400);
  expect((await request(account, '/bulk-actions?cursor=')).status).toBe(400);
  expect((await request(account, '/bulk-actions?cursor=invalid')).status).toBe(400);
  expect((await request(account, '/bulk-actions/invalid-id')).status).toBe(400);
  const oversized = await request(account, '/bulk-actions', { method: 'POST', body: { junk: 'a'.repeat(103000) } });
  expect(oversized).toMatchObject({ status: 413, body: { statusCode: 413 } });
  const future = await create(foreign, { ...valid, scheduledAt: new Date(Date.now() + 86_400_000).toISOString() });
  await expect(prisma.$executeRaw`
    UPDATE bulk_actions SET success = 1 WHERE id = ${future.id}::uuid
  `).rejects.toMatchObject({ code: 'P2010', meta: { code: '23514' } });
  expect(await stats(foreign, future.id)).toMatchObject({ status: 'SCHEDULED', total: null, success: 0 });
  await prisma.bulkAction.delete({ where: { id: future.id } });
  const action = await create(account, valid);
  const summary = await complete(account, action.id);
  expect(summary.status).toBe('COMPLETED');
  assertCounts(summary, { total: 0, success: 0, failed: 0, skipped: 0 });
  expect((await logs(account, action.id)).items).toEqual([]);
  expect((await request(account, `/bulk-actions/${action.id}/logs?status=UNKNOWN`)).status).toBe(400);
  for (const suffix of ['', '/stats', '/logs']) {
    expect((await request(foreign, `/bulk-actions/${action.id}${suffix}`)).status).toBe(404);
  }
  expect((await request(foreign, '/bulk-actions')).body.items).toEqual([]);
  expect((await request(foreign, '/contacts')).body.items).toEqual([]);
  expect((await request(account, `/bulk-actions/${randomUUID()}`)).status).toBe(404);
});

test('updates multiple fields once, safely fails absent or foreign IDs, and paginates persisted results', async () => {
  const ours = await fixture(['first@example.test', 'second@example.test']);
  const foreign = await fixture(['foreign@example.test']);
  const missingId = randomUUID();
  const key = randomUUID();
  const changes = { name: 'Renamed contact', email: 'result@example.test', age: 44, status: 'INACTIVE' };
  const body = payload({ ids: [...ours.ids, foreign.ids[0], missingId] }, { changes });
  const [action, replay] = await Promise.all([create(ours.account, body, key), create(ours.account, body, key)]);
  expect(action.id).toBe(replay.id);
  const conflict = await request(ours.account, '/bulk-actions', {
    method: 'POST', body: { ...body, changes: { age: 45 } }, key,
  });
  expect(conflict.status).toBe(409);
  const summary = await complete(ours.account, action.id);
  expect(summary.status).toBe('COMPLETED_WITH_ERRORS');
  assertCounts(summary, { total: 4, success: 2, failed: 2, skipped: 0 });
  for (const id of ours.ids) expect(await contact(ours.account, id)).toMatchObject(changes);
  expect(await contact(foreign.account, foreign.ids[0])).toMatchObject({ email: 'foreign@example.test', age: 20, status: 'ACTIVE' });

  const detail = await request(ours.account, `/bulk-actions/${action.id}`);
  expect(detail.status).toBe(200);
  expect(detail.body).toMatchObject({ id: action.id, status: summary.status });
  const failureIds = [];
  let cursor;
  do {
    const page = await logs(ours.account, action.id, { status: 'FAILED', limit: '1', ...(cursor ? { cursor } : {}) });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({ status: 'FAILED', errorCode: 'NOT_FOUND' });
    failureIds.push(page.items[0].entityId);
    cursor = page.nextCursor;
    expect(failureIds.length).toBeLessThanOrEqual(2);
  } while (cursor);
  expect(failureIds.sort()).toEqual([foreign.ids[0], missingId].sort());
  const successes = await logs(ours.account, action.id, { status: 'SUCCESS' });
  expect(successes.items.map((item) => item.entityId).sort()).toEqual(ours.ids);
  const contacts = await request(ours.account, '/contacts?limit=1');
  expect(contacts.status).toBe(200);
  expect(contacts.body.items).toHaveLength(1);
  expect(contacts.body.items[0]).toMatchObject(changes);
  expect(contacts.body.nextCursor).toBeTruthy();
  const nextContacts = await request(ours.account, `/contacts?limit=1&cursor=${encodeURIComponent(contacts.body.nextCursor)}`);
  expect(nextContacts.body.items[0].id).not.toBe(contacts.body.items[0].id);

  const foreignAction = await create(foreign.account, payload({ filter: { minAge: 100 } }), key);
  expect(foreignAction.id).not.toBe(action.id);
  await complete(foreign.account, foreignAction.id);
  const second = await create(ours.account, payload({ filter: { minAge: 100 } }));
  await complete(ours.account, second.id);
  const firstPage = await request(ours.account, '/bulk-actions?limit=1');
  expect(firstPage.status).toBe(200);
  expect(firstPage.body.items).toHaveLength(1);
  expect(firstPage.body.nextCursor).toBeTruthy();
  const secondPage = await request(ours.account, `/bulk-actions?limit=1&cursor=${encodeURIComponent(firstPage.body.nextCursor)}`);
  expect(secondPage.status).toBe(200);
  expect(secondPage.body.items).toHaveLength(1);
  expect([...firstPage.body.items, ...secondPage.body.items].map((item) => item.id).sort()).toEqual([action.id, second.id].sort());
  expect(secondPage.body.nextCursor).toBeFalsy();
  const errorsOnly = await request(ours.account, '/bulk-actions?status=COMPLETED_WITH_ERRORS');
  expect(errorsOnly.body.items.map((item) => item.id)).toEqual([action.id]);
});

test('deduplicates on the globally selected original email and skips only selected duplicates', async () => {
  const { account, ids } = await fixture([
    ' SHARED@example.test ', '\tShared@EXAMPLE.TEST\r\n', 'solo@example.test', 'shared@example.test', null, null, '', ' \t',
  ]);
  const action = await create(account, payload({ filter: { status: 'ACTIVE', minAge: 21, maxAge: 27 } }, {
    changes: { email: 'changed@example.test', age: 81 },
    deduplicateByEmail: true,
  }));
  const summary = await complete(account, action.id);
  expect(summary.status).toBe('COMPLETED');
  assertCounts(summary, { total: 7, success: 6, failed: 0, skipped: 1 });
  expect(await contact(account, ids[0])).toMatchObject({ email: ' SHARED@example.test ', age: 20 });
  expect(await contact(account, ids[3])).toMatchObject({ email: 'shared@example.test', age: 23 });
  for (const id of [ids[1], ids[2], ...ids.slice(4)]) {
    expect(await contact(account, id)).toMatchObject({ email: 'changed@example.test', age: 81 });
  }
  const skipped = await logs(account, action.id, { status: 'SKIPPED' });
  expect(skipped.items).toHaveLength(1);
  expect(skipped.items[0]).toMatchObject({ entityId: ids[3], status: 'SKIPPED', errorCode: 'DUPLICATE_EMAIL' });
});

test('materializes and executes a registered synthetic entity and action through the engine', async () => {
  await stopWorkers();
  const { account, ids } = await fixture(['extension1@example.test', 'extension2@example.test']);
  const foreign = await fixture(['foreign-extension@example.test']);
  const { BulkActionService } = require('../dist/action-service');
  const { Registry } = require('../dist/registry');
  const { WorkEngine } = require('../dist/work');
  const adapter = {
    filterSchema: z.strictObject({ tagged: z.boolean() }),
    selectable(tenant, selection) {
      return Prisma.sql`
        SELECT id AS entity_id, NULL::text AS dedupe_key FROM contacts
        WHERE account_id = ${tenant}::uuid AND (name LIKE 'Tagged %') = ${selection.filter.tagged}`;
    },
  };
  const handler = {
    changesSchema: z.strictObject({ prefix: z.string().min(1).max(20) }),
    async apply(tx, tenant, targets, { prefix: tag }) {
      const rows = await tx.$queryRaw`
        UPDATE contacts SET name = ${tag} || name
        WHERE account_id = ${tenant}::uuid
          AND id IN (SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(targets)}::jsonb))
        RETURNING id`;
      return new Set(rows.map(({ id }) => id));
    },
  };
  const registry = new Registry().register('labelled-record', adapter, { tag: handler });
  const service = new BulkActionService(prisma, registry);
  const engine = new WorkEngine(prisma, registry);
  const { action } = await service.create(account, undefined, {
    entity: 'labelled-record', action: 'tag', selection: { filter: { tagged: false } }, changes: { prefix: 'Tagged ' },
  });
  const batch = async (ordinal) => {
    const [row] = await prisma.$queryRaw`
      SELECT id::text AS id FROM bulk_action_batches WHERE action_id = ${action.id}::uuid AND ordinal = ${ordinal}`;
    return row.id;
  };
  await engine.process(await batch(0));
  await engine.process(await batch(1));
  assertCounts(await stats(account, action.id), { total: 2, success: 2, failed: 0, skipped: 0 });
  for (const id of ids) expect(await contact(account, id)).toMatchObject({ name: 'Tagged Before update' });
  expect(await contact(foreign.account, foreign.ids[0])).toMatchObject({ name: 'Before update' });
});

test('streams scoped progress from a queued action through terminal completion', async () => {
  await stopWorkers();
  const { account } = await fixture(['stream@example.test']);
  const foreignAccount = (await fixture([])).account;
  const action = await create(account, payload({ filter: {} }));
  const url = baseUrl + '/bulk-actions/' + action.id + '/events';
  const fetchEvents = (accountId) => fetch(url, {
    headers: { 'x-account-id': accountId, accept: 'text/event-stream' },
    signal: AbortSignal.timeout(55_000),
  });
  expect((await fetchEvents(foreignAccount)).status).toBe(404);
  const stream = await fetchEvents(account);
  expect(stream.status).toBe(200);
  expect(stream.headers.get('content-type')).toContain('text/event-stream');
  await startWorker();
  const body = await stream.text();
  const progress = body.split('\n')
    .filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));
  expect(progress[0]).toMatchObject({ id: action.id, status: 'QUEUED', progress: null });
  expect(progress.at(-1)).toMatchObject({ id: action.id, status: 'COMPLETED', progress: 100, success: 1 });
});

test('records terminal preparation failure for a retired action registration', async () => {
  await stopWorkers();
  const { account } = await fixture(['unchanged@example.test']);
  const action = await create(account, payload({ filter: {} }));
  await prisma.bulkAction.update({ where: { id: action.id }, data: { action: 'retired-handler' } });
  await startWorker();
  const summary = await complete(account, action.id);
  expect(summary).toMatchObject({ status: 'FAILED', errorCode: 'UNSUPPORTED_ACTION', total: null, processed: 0 });
  expect((await logs(account, action.id)).items).toHaveLength(0);
});

test('persists a future timestamp and reconciles an overdue action after a worker restart', async () => {
  const { account, ids } = await fixture(['scheduled@example.test']);
  const dueAt = Date.now() + 2_500;
  const scheduledAt = new Date(dueAt + (5 * 60 + 30) * 60_000).toISOString().replace('Z', '+05:30');
  const action = await create(account, payload({ ids }, { scheduledAt }));
  expect(action.status).toBe('SCHEDULED');
  await pause(300);
  expect(await stats(account, action.id)).toMatchObject({ status: 'SCHEDULED', processed: 0 });
  expect(await contact(account, ids[0])).toMatchObject({ name: 'Before update' });
  await stopWorkers();
  await pause(Math.max(0, dueAt - Date.now() + 75));
  expect(await contact(account, ids[0])).toMatchObject({ name: 'Before update' });
  await startWorker();
  const summary = await complete(account, action.id);
  assertCounts(summary, { total: 1, success: 1, failed: 0, skipped: 0 });
  const detail = (await request(account, `/bulk-actions/${action.id}`)).body;
  expect(Date.parse(detail.scheduledAt)).toBe(dueAt);
  expect(Date.parse(detail.startedAt)).toBeGreaterThanOrEqual(dueAt);
  expect(await contact(account, ids[0])).toMatchObject({ name: 'Updated contact' });
});

test('shares a weighted rolling quota across jobs and worker processes while allowing another account', async () => {
  await stopWorkers();
  const first = await fixture(Array.from({ length: 8 }, (_, i) => `main${i}@example.test`));
  const other = await fixture(['other1@example.test', 'other2@example.test']);
  const throttle = { RATE_LIMIT: '4', RATE_WINDOW_MS: '5000', WORKER_CONCURRENCY: '1', TEST_BATCH_DELAY_MS: '150' };
  const consumers = await Promise.all([startWorker(throttle), startWorker(throttle)]);
  const [firstAction, secondAction, otherAction] = await Promise.all([
    create(first.account, payload({ ids: first.ids.slice(0, 4) })),
    create(first.account, payload({ ids: first.ids.slice(4) })),
    create(other.account, payload({ ids: other.ids })),
  ]);
  const observe = async () => {
    const [a, b, c] = await Promise.all([
      stats(first.account, firstAction.id), stats(first.account, secondAction.id), stats(other.account, otherAction.id),
    ]);
    return { sameAccount: a.success + b.success, otherAccount: c.success };
  };
  await eventually('First window did not admit the configured quota for both tenants', observe,
    (view) => view.sameAccount === 4 && view.otherAccount === 2, 4_000);
  await pause(150);
  expect(await observe()).toEqual({ sameAccount: 4, otherAccount: 2 });
  const firstWindow = await reservations(first.account);
  expect(firstWindow.reduce((sum, row) => sum + Number(row.weight), 0)).toBe(4);
  const [firstDone, secondDone, otherDone] = await Promise.all([
    complete(first.account, firstAction.id), complete(first.account, secondAction.id), complete(other.account, otherAction.id),
  ]);
  assertCounts(firstDone, { total: 4, success: 4, failed: 0, skipped: 0 });
  assertCounts(secondDone, { total: 4, success: 4, failed: 0, skipped: 0 });
  assertCounts(otherDone, { total: 2, success: 2, failed: 0, skipped: 0 });
  const lastWindow = await reservations(first.account);
  // The limiter may prune expired rows before admitting the second window.
  const allReservations = [...new Map([...firstWindow, ...lastWindow].map((row) => [row.id, row])).values()];
  expect(allReservations.reduce((sum, row) => sum + Number(row.weight), 0)).toBe(8);
  for (const { admittedAt: end } of allReservations) {
    const weight = allReservations
      .filter(({ admittedAt }) => admittedAt > end - 5_000 && admittedAt <= end)
      .reduce((sum, row) => sum + Number(row.weight), 0);
    expect(weight).toBeLessThanOrEqual(4);
  }
  await Promise.all(consumers.map((consumer) => eventually('A worker did not commit any batches',
    () => event(consumer, 'batch_committed'), Boolean, 1_000)));
});

test.each(['before-commit', 'after-commit'])('recovers a worker crash %s without double counting or rewriting completed work', async (phase) => {
  await stopWorkers();
  const { account, ids } = await fixture(['crash@example.test']);
  const worker = await startWorker({ TEST_WORKER_CRASH: phase });
  const action = await create(account, payload({ ids }));
  const exit = await eventually('Fault-injected worker did not exit', () => worker.exit, Boolean);
  expect(exit.code).toBe(91);
  if (phase === 'before-commit') {
    expect(await contact(account, ids[0])).toMatchObject({ name: 'Before update' });
    expect(await stats(account, action.id)).toMatchObject({ success: 0, processed: 0 });
  } else {
    expect(await contact(account, ids[0])).toMatchObject({ name: 'Updated contact' });
    await prisma.$executeRaw`UPDATE contacts SET name = 'Updated after commit' WHERE id = ${ids[0]}::uuid AND account_id = ${account}::uuid`;
  }
  const replacement = await startWorker();
  const summary = await complete(account, action.id);
  assertCounts(summary, { total: 1, success: 1, failed: 0, skipped: 0 });
  if (phase === 'after-commit') {
    await eventually('Redis did not redeliver the already committed work', () => event(replacement, 'batch_noop', action.id), Boolean);
    expect(await contact(account, ids[0])).toMatchObject({ name: 'Updated after commit' });
  } else {
    expect(await contact(account, ids[0])).toMatchObject({ name: 'Updated contact' });
  }
  expect((await logs(account, action.id)).items).toHaveLength(1);
});

test('recreates unacknowledged work from PostgreSQL after the Redis queue state is lost', async () => {
  await stopWorkers();
  const { account, ids } = await fixture(['queue-loss@example.test']);
  const worker = await startWorker({ TEST_WORKER_CRASH: 'before-commit' });
  const action = await create(account, payload({ ids }));
  const exit = await eventually('Fault-injected worker did not exit', () => worker.exit, Boolean);
  expect(exit.code).toBe(91);
  const admissionBeforeLoss = await reservations(account);
  expect(admissionBeforeLoss.map((row) => Number(row.weight))).toEqual([1]);
  expect(await removeTestQueueState()).toBeGreaterThan(0);
  expect(await removeTestQueueState()).toBe(0);
  expect(await reservations(account)).toEqual(admissionBeforeLoss);
  expect(await contact(account, ids[0])).toMatchObject({ name: 'Before update' });
  expect(await stats(account, action.id)).toMatchObject({ success: 0, processed: 0 });
  const replacement = await startWorker();
  const summary = await complete(account, action.id);
  expect(summary.status).toBe('COMPLETED');
  assertCounts(summary, { total: 1, success: 1, failed: 0, skipped: 0 });
  await eventually('Replacement worker did not commit the reconstructed batch',
    () => event(replacement, 'batch_committed', action.id), Boolean, 1_000);
  expect((await reservations(account)).map((row) => Number(row.weight))).toEqual([1, 1]);
  expect(await contact(account, ids[0])).toMatchObject({ name: 'Updated contact' });
});

test('keeps work durable and dispatches it after a live Redis connection outage', async () => {
  await stopWorkers();
  const upstream = new URL(env.REDIS_URL);
  const sockets = new Set();
  let online = true;
  const proxy = createServer((client) => {
    if (!online) {
      client.destroy();
      return;
    }
    const broker = createConnection({ host: upstream.hostname, port: Number(upstream.port || 6379) });
    for (const socket of [client, broker]) {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.once('close', () => {
        sockets.delete(socket);
        client.destroy();
        broker.destroy();
      });
    }
    client.pipe(broker).pipe(client);
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  try {
    const workerUrl = new URL(upstream);
    workerUrl.hostname = '127.0.0.1';
    workerUrl.port = String(proxy.address().port);
    const worker = await startWorker({ REDIS_URL: workerUrl.href });
    online = false;
    for (const socket of sockets) socket.destroy();
    const { account } = await fixture(['broker-outage@example.test']);
    const action = await create(account, payload({ filter: {} }));
    expect(action.status).toBe('QUEUED');
    await eventually('Dispatcher did not observe broker loss', () => event(worker, 'dispatch_error'), Boolean);
    expect(await stats(account, action.id)).toMatchObject({ status: 'QUEUED', total: null, processed: 0 });
    online = true;
    const summary = await complete(account, action.id);
    assertCounts(summary, { total: 1, success: 1, failed: 0, skipped: 0 });
    expect((await logs(account, action.id)).items).toHaveLength(1);
  } finally {
    await stopWorkers();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => proxy.close(resolve));
  }
});

test('retries a transient failure, reserves the retry weight, and commits the successful result once', async () => {
  await stopWorkers();
  const { account, ids } = await fixture(['retry@example.test']);
  await startWorker({ TEST_FAIL_BATCH: 'once' });
  const action = await create(account, payload({ ids }));
  const summary = await complete(account, action.id);
  expect(summary.status).toBe('COMPLETED');
  assertCounts(summary, { total: 1, success: 1, failed: 0, skipped: 0 });
  expect((await reservations(account)).map((row) => Number(row.weight))).toEqual([1, 1]);
  expect((await logs(account, action.id)).items).toHaveLength(1);
  expect(await contact(account, ids[0])).toMatchObject({ name: 'Updated contact' });
});

test.each([
  ['permanent', 'BATCH_FAILED', 1],
  ['transient', 'RETRIES_EXHAUSTED', 4],
])('records a %s batch failure as a terminal outcome without modifying contacts', async (mode, errorCode, admissions) => {
  await stopWorkers();
  const { account, ids } = await fixture(['broken1@example.test', 'broken2@example.test']);
  await startWorker({ TEST_FAIL_BATCH: mode });
  const action = await create(account, payload({ ids }));
  const summary = await complete(account, action.id);
  expect(summary.status).toBe('COMPLETED_WITH_ERRORS');
  assertCounts(summary, { total: 2, success: 0, failed: 2, skipped: 0 });
  const failed = (await logs(account, action.id, { status: 'FAILED' })).items;
  expect(failed).toHaveLength(2);
  expect(failed.map((item) => item.entityId).sort()).toEqual(ids);
  for (const item of failed) expect(item).toMatchObject({ status: 'FAILED', errorCode });
  expect((await reservations(account)).map((row) => Number(row.weight))).toEqual(Array(admissions).fill(2));
  for (const id of ids) expect(await contact(account, id)).toMatchObject({ name: 'Before update' });
});
