const demoAccount = '00000000-0000-4000-8000-000000000001';

async function seed(db, accountId, count) {
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`
      INSERT INTO accounts (id, name) VALUES (${accountId}::uuid, 'Synthetic CRM')
      ON CONFLICT (id) DO NOTHING
    `;
    await tx.$executeRaw`
      INSERT INTO contacts (id, account_id, name, email, age, status)
      SELECT md5(${accountId} || ':' || n)::uuid, ${accountId}::uuid, 'Synthetic Contact ' || n,
        'person-' || n || '@example.test', 18 + (n % 55), 'ACTIVE'
      FROM generate_series(1, ${count}::int) AS n
      ON CONFLICT (id) DO NOTHING
    `;
  }, { timeout: 120_000 });
  return db.contact.count({ where: { accountId } });
}

if (require.main === module) {
  const { PrismaClient } = require('@prisma/client');
  const db = new PrismaClient();
  const countArg = process.argv.slice(2);
  const match = countArg.length === 1 ? /^--count=(\d+)$/.exec(countArg[0]) : null;
  const count = countArg.length === 0 ? 100 : Number(match?.[1]);
  if (!Number.isSafeInteger(count) || count < 1 || count > 1_000_000) {
    process.stderr.write('Usage: npm run seed -- --count=100 (1 to 1000000)\n');
    process.exitCode = 1;
  } else {
    seed(db, demoAccount, count)
      .then((total) => console.log(JSON.stringify({ accountId: demoAccount, contacts: total })))
      .catch((error) => {
        console.error('Synthetic seed failed:', error.code ?? error.name);
        process.exitCode = 1;
      })
      .finally(() => db.$disconnect());
  }
}

module.exports = { seed, demoAccount };
