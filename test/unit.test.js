const { Prisma } = require('@prisma/client');
const { z } = require('zod');
const { BulkActionService, statsView } = require('../dist/action-service');
const { contactAdapter } = require('../dist/contact');
const { Registry, selectionSchema } = require('../dist/registry');

const accountId = '00000000-0000-4000-8000-000000000001';
const firstId = '00000000-0000-4000-8000-00000000aa01';
const secondId = '00000000-0000-4000-8000-00000000aa02';

test('uses a synthetic entity and action through the existing registration and create path', async () => {
  const adapter = {
    filterSchema: z.strictObject({ label: z.string().trim().min(1) }),
    selectable: (account, selection) => Prisma.sql`
      SELECT id AS entity_id, NULL::text AS dedupe_key
      FROM example_records WHERE account_id = ${account}::uuid AND label = ${selection.filter.label}`,
  };
  const handler = {
    changesSchema: z.strictObject({ archived: z.boolean() }),
    apply: jest.fn().mockResolvedValue(new Set([firstId])),
  };
  const registry = new Registry().register('example-record', adapter, { archive: handler });
  const registration = registry.resolve('example-record', 'archive');
  expect(registration).toEqual({ adapter, handler });
  expect(registry.resolve('example-record', 'toString')).toBeUndefined();
  expect(() => registry.register('example-record', adapter, { archive: handler })).toThrow('Duplicate entity registration');

  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([{ id: accountId }]),
    $executeRaw: jest.fn().mockResolvedValue(1),
    bulkAction: {
      findUniqueOrThrow: jest.fn().mockImplementation(({ where: { id } }) => ({
        id, entity: 'example-record', action: 'archive', status: 'QUEUED', total: null, success: 0, failed: 0, skipped: 0,
      })),
    },
  };
  const db = { $transaction: (callback) => callback(tx) };
  const service = new BulkActionService(db, registry);
  const body = {
    entity: 'example-record', action: 'archive', selection: { filter: { label: ' review ' } }, changes: { archived: true },
  };
  const result = await service.create(accountId, undefined, body);
  expect(result).toMatchObject({
    replay: false, action: { entity: 'example-record', action: 'archive', status: 'QUEUED', total: null, processed: 0 },
  });
  expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
  expect(tx.$executeRaw.mock.calls[0]).toEqual(expect.arrayContaining([
    accountId, 'example-record', 'archive', '{"filter":{"label":"review"}}', '{"archived":true}',
  ]));
  await expect(service.create(accountId, undefined, { ...body, changes: { age: 50 } })).rejects.toMatchObject({ status: 400 });
  expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
});

test('normalizes explicit IDs in the shared selection schema and bounds their count', () => {
  const schema = selectionSchema(contactAdapter);
  expect(schema.parse({ ids: [secondId, firstId.toUpperCase(), firstId] })).toEqual({ ids: [firstId, secondId] });
  expect(schema.safeParse({ ids: [] }).success).toBe(false);
  expect(schema.safeParse({ ids: Array(2001).fill(firstId) }).success).toBe(false);
  expect(schema.safeParse({ ids: [firstId], filter: {} }).success).toBe(false);
});

test('represents an unknown, empty, and partially processed snapshot without recounting logs', () => {
  const waiting = { id: firstId, status: 'SCHEDULED', total: null, success: 0, failed: 0, skipped: 0 };
  expect(statsView(waiting)).toMatchObject({ processed: 0, remaining: null, progress: null });
  expect(statsView({ ...waiting, total: 0, status: 'COMPLETED' })).toMatchObject({ processed: 0, remaining: 0, progress: 100 });
  expect(statsView({ ...waiting, total: 5, status: 'PROCESSING', success: 1, failed: 1, skipped: 1 }))
    .toMatchObject({ processed: 3, remaining: 2, progress: 60, success: 1, failed: 1, skipped: 1 });
});
