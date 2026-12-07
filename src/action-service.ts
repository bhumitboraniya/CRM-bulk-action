import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { actionStatuses, itemStatuses, Registry, selectionSchema, uuid } from './registry';

const createSchema = z.strictObject({
  entity: z.string().min(1).max(64),
  action: z.string().min(1).max(64),
  selection: z.unknown(),
  changes: z.unknown(),
  deduplicateByEmail: z.boolean().default(false),
  scheduledAt: z.iso.datetime({ offset: true }).refine((value) => {
    const date = new Date(value);
    return !/\.\d{4}/.test(value) && Number.isFinite(date.getTime())
      && date.getUTCFullYear() >= 1 && date.getUTCFullYear() <= 9999;
  }).optional(),
});

export const limitSchema = z.string().regex(/^[0-9]{1,3}$/).transform(Number)
  .pipe(z.number().int().min(1).max(200)).optional().default(50);
export const actionListSchema = z.strictObject({
  limit: limitSchema,
  status: z.enum(actionStatuses).optional(),
  cursor: z.string().min(1).max(100).optional(),
});
export const logListSchema = z.strictObject({
  limit: limitSchema,
  status: z.enum(itemStatuses).optional(),
  cursor: uuid.optional(),
});
export const contactListSchema = z.strictObject({ limit: limitSchema, cursor: uuid.optional() });
export const idempotencySchema = z.string().regex(/^[!-~]{1,128}$/).optional();

const actionFields = {
  id: true, status: true, total: true, success: true, failed: true, skipped: true, errorCode: true,
  entity: true, action: true, scheduledAt: true, createdAt: true, startedAt: true, preparedAt: true,
  finishedAt: true, deduplicateByEmail: true,
} satisfies Prisma.BulkActionSelect;
type ActionSummary = Prisma.BulkActionGetPayload<{ select: typeof actionFields }>;

export function validate<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  throw new BadRequestException({
    message: 'Invalid input',
    fields: parsed.error.issues.map(({ path, code }) => ({ path: path.map(String).join('.'), code })),
  });
}

export function statsView(row: ActionSummary) {
  const { id, status, total, success, failed, skipped, errorCode } = row;
  const processed = success + failed + skipped;
  return {
    id, status, total, processed, success, failed, skipped, errorCode,
    remaining: total === null ? null : total - processed,
    progress: total === null ? null : total === 0 ? 100 : Math.floor(100 * processed / total),
  };
}

export function actionView(row: ActionSummary) {
  const { entity, action, scheduledAt, createdAt, startedAt, preparedAt, finishedAt, deduplicateByEmail } = row;
  return {
    ...statsView(row), entity, action, scheduledAt, createdAt, startedAt, preparedAt, finishedAt, deduplicateByEmail,
  };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).sort(([a], [b]) => a.localeCompare(b));
    return '{' + entries.map(([k, v]) => JSON.stringify(k) + ':' + canonical(v)).join(',') + '}';
  }
  return JSON.stringify(value);
}

export function page<T>(rows: T[], limit: number, cursorOf: (row: T) => string) {
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? cursorOf(items[items.length - 1]) : null };
}

const listCursor = z.tuple([z.iso.datetime(), uuid]);
function unpackCursor(cursor: string) {
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(cursor)) throw new Error();
    return validate(listCursor, JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
  } catch {
    throw new BadRequestException('Invalid cursor');
  }
}

export class BulkActionService {
  constructor(private readonly db: PrismaClient, private readonly registry: Registry) {}

  async create(accountId: string, key: string | undefined, body: unknown) {
    const input = validate(createSchema, body);
    const registration = this.registry.resolve(input.entity, input.action);
    if (!registration) throw new BadRequestException('Unsupported entity and action');
    const selection = validate(selectionSchema(registration.adapter), input.selection);
    const changes = validate(registration.handler.changesSchema, input.changes);
    const scheduledAt = input.scheduledAt && new Date(input.scheduledAt).toISOString();
    const { entity, action, deduplicateByEmail } = input;
    const hash = createHash('sha256').update(canonical({
      entity, action, selection, changes, deduplicateByEmail, scheduledAt: scheduledAt ?? null,
    })).digest('hex');

    return this.db.$transaction(async (tx) => {
      const account = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM accounts WHERE id = ${accountId}::uuid FOR KEY SHARE
      `;
      if (!account.length) throw new NotFoundException('Account not found');
      const id = randomUUID();
      const inserted = await tx.$executeRaw`
        INSERT INTO bulk_actions (
          id, account_id, entity, action, selection, changes, deduplicate_by_email,
          idempotency_key, request_hash, status, scheduled_at
        )
        VALUES (${id}::uuid, ${accountId}::uuid, ${entity}, ${action},
          ${JSON.stringify(selection)}::jsonb, ${JSON.stringify(changes)}::jsonb, ${deduplicateByEmail},
          ${key ?? null}, ${hash},
          CASE WHEN ${scheduledAt ?? null}::timestamptz > CURRENT_TIMESTAMP THEN 'SCHEDULED' ELSE 'QUEUED' END,
          ${scheduledAt ?? null}::timestamptz
        )
        ON CONFLICT (account_id, idempotency_key) DO NOTHING
      `;
      if (inserted) {
        await tx.$executeRaw`
          INSERT INTO bulk_action_batches (action_id, ordinal, size, available_at, next_dispatch_at)
          SELECT id, 0, 0, GREATEST(CURRENT_TIMESTAMP, scheduled_at), GREATEST(CURRENT_TIMESTAMP, scheduled_at)
          FROM bulk_actions WHERE id = ${id}::uuid
        `;
        return { action: actionView(await tx.bulkAction.findUniqueOrThrow({ where: { id } })), replay: false };
      }
      if (!key) throw new Error('Expected an idempotency key for insert conflict');
      const prior = await tx.bulkAction.findUniqueOrThrow({
        where: { accountId_idempotencyKey: { accountId, idempotencyKey: key } },
      });
      if (prior.requestHash !== hash) throw new ConflictException('Idempotency key already used');
      return { action: actionView(prior), replay: true };
    });
  }

  async get(accountId: string, id: string) {
    const row = await this.db.bulkAction.findFirst({ where: { id, accountId }, select: actionFields });
    if (!row) throw new NotFoundException('Action not found');
    return row;
  }

  async list(accountId: string, { limit, status, cursor }: z.output<typeof actionListSchema>) {
    const after = cursor && unpackCursor(cursor);
    const boundary = after
      ? Prisma.sql`AND (created_at, id) < (${after[0]}::timestamptz, ${after[1]}::uuid)`
      : Prisma.empty;
    const rows = await this.db.$queryRaw<ActionSummary[]>`
      SELECT id, status, total, success, failed, skipped, error_code AS "errorCode",
        entity, action, scheduled_at AS "scheduledAt", created_at AS "createdAt", started_at AS "startedAt",
        prepared_at AS "preparedAt", finished_at AS "finishedAt", deduplicate_by_email AS "deduplicateByEmail"
      FROM bulk_actions WHERE account_id = ${accountId}::uuid
        ${status ? Prisma.sql`AND status = ${status}` : Prisma.empty}
        ${boundary}
      ORDER BY created_at DESC, id DESC LIMIT ${limit + 1}::int
    `;
    const result = page(rows, limit, (row) =>
      Buffer.from(JSON.stringify([row.createdAt.toISOString(), row.id])).toString('base64url'),
    );
    return { ...result, items: result.items.map(actionView) };
  }

  async logs(accountId: string, id: string, { limit, status, cursor }: z.output<typeof logListSchema>) {
    await this.get(accountId, id);
    const rows = await this.db.actionItem.findMany({
      where: { actionId: id, action: { accountId }, status, entityId: cursor ? { gt: cursor } : undefined },
      select: { entityId: true, status: true, errorCode: true, processedAt: true },
      orderBy: { entityId: 'asc' }, take: limit + 1,
    });
    return page(rows, limit, (row) => row.entityId);
  }

  async contacts(accountId: string, { limit, cursor }: z.output<typeof contactListSchema>) {
    const rows = await this.db.contact.findMany({
      where: { accountId, id: cursor ? { gt: cursor } : undefined },
      select: { id: true, name: true, email: true, age: true, status: true },
      orderBy: { id: 'asc' }, take: limit + 1,
    });
    return page(rows, limit, (row) => row.id);
  }
}
