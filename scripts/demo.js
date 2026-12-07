const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { demoAccount } = require('./seed');

async function request(base, path, account = demoAccount, init = {}, expected = 200) {
  const response = await fetch(base + path, {
    ...init,
    signal: AbortSignal.timeout(10000),
    headers: { 'x-account-id': account, ...init.headers },
  });
  if (response.status !== expected) throw new Error(path + ' returned HTTP ' + response.status);
  return response.json();
}

async function main() {
  const base = process.env.API_URL ?? 'http://127.0.0.1:3000';
  const contacts = await request(base, '/contacts?limit=3');
  if (contacts.items.length !== 3) throw new Error('Seed at least three demo contacts first');
  const ids = contacts.items.map(({ id }) => id);
  const changes = { name: 'Verified Synthetic Contact', status: 'INACTIVE', age: 42 };
  const body = {
    entity: 'contact', action: 'update', selection: { ids: [...ids, randomUUID()] }, changes,
  };
  const options = {
    method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID() },
    body: JSON.stringify(body),
  };
  const action = await request(base, '/bulk-actions', demoAccount, options, 202);
  const replay = await request(base, '/bulk-actions', demoAccount, options, 202);
  if (replay.id !== action.id) throw new Error('Idempotent replay returned another action');
  const path = '/bulk-actions/' + action.id;
  const deadline = Date.now() + 45_000;
  let stats = await request(base, path + '/stats');
  while (['SCHEDULED', 'QUEUED', 'PREPARING', 'PROCESSING'].includes(stats.status) && Date.now() < deadline) {
    await delay(200);
    stats = await request(base, path + '/stats');
  }
  const list = await request(base, '/bulk-actions?limit=1');
  const detail = await request(base, path);
  const failures = await request(base, path + '/logs?status=FAILED');
  const after = await request(base, '/contacts?limit=3');
  await request(base, path, randomUUID(), {}, 404);
  if (stats.status !== 'COMPLETED_WITH_ERRORS' || stats.success !== 3 || stats.failed !== 1
      || stats.processed !== 4 || stats.remaining !== 0 || stats.progress !== 100
      || list.items[0]?.id !== action.id || detail.status !== stats.status
      || failures.items[0]?.errorCode !== 'NOT_FOUND' || failures.items.length !== 1
      || after.items.some(({ name, age, status }) => name !== changes.name || age !== changes.age || status !== changes.status)) {
    throw new Error('Demo assertions failed');
  }
  console.log(JSON.stringify({ demo: 'pass', actionId: action.id, stats, filteredError: 'NOT_FOUND' }, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { request };
