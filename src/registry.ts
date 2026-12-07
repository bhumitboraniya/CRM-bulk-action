import { Prisma } from '@prisma/client';
import { z } from 'zod';

export const uuid = z.guid().transform((value) => value.toLowerCase());
export const actionStatuses = [
  'SCHEDULED', 'QUEUED', 'PREPARING', 'PROCESSING', 'COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED',
] as const;
export const itemStatuses = ['PENDING', 'SUCCESS', 'FAILED', 'SKIPPED'] as const;

export interface EntityAdapter {
  filterSchema: z.ZodType<Prisma.InputJsonObject>;
  selectable(accountId: string, selection: Prisma.JsonValue): Prisma.Sql;
}

export interface ActionHandler {
  changesSchema: z.ZodType<Prisma.InputJsonObject>;
  apply(
    tx: Prisma.TransactionClient, accountId: string, entityIds: string[], changes: Prisma.JsonValue,
  ): Promise<Set<string>>;
}

export class Registry {
  private readonly entities = new Map<string, {
    adapter: EntityAdapter;
    handlers: Readonly<Record<string, ActionHandler | undefined>>;
  }>();

  register(entity: string, adapter: EntityAdapter, handlers: Record<string, ActionHandler>) {
    if (this.entities.has(entity)) throw new Error('Duplicate entity registration');
    this.entities.set(entity, { adapter, handlers: { ...handlers } });
    return this;
  }

  resolve(entity: string, action: string) {
    const entry = this.entities.get(entity);
    const handler = entry && Object.hasOwn(entry.handlers, action) ? entry.handlers[action] : undefined;
    return entry && handler ? { adapter: entry.adapter, handler } : undefined;
  }
}

export function selectionSchema(adapter: EntityAdapter) {
  return z.union([
    z.strictObject({
      ids: z.array(uuid).min(1).max(2000).transform((ids) => [...new Set(ids)].sort()),
    }),
    z.strictObject({ filter: adapter.filterSchema }),
  ]);
}

// Acknowledged by the engine as permanent. Keep these codes safe to expose.
export class PermanentWorkError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}
