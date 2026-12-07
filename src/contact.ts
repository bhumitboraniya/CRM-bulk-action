import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { ActionHandler, EntityAdapter, Registry, selectionSchema } from './registry';

const status = z.enum(['ACTIVE', 'INACTIVE', 'ARCHIVED']);
const age = z.number().int().min(0).max(130);
const normalizedEmail = Prisma.sql`NULLIF(lower(regexp_replace(c.email, '^[[:space:]]+|[[:space:]]+$', '', 'g')), '')`;
export const contactFilter = z.strictObject({
  status: status.optional(),
  minAge: age.optional(),
  maxAge: age.optional(),
}).refine(({ minAge, maxAge }) => minAge === undefined || maxAge === undefined || minAge <= maxAge);

export const contactAdapter: EntityAdapter = {
  filterSchema: contactFilter,
  selectable(accountId, selection) {
    const target = selectionSchema(contactAdapter).parse(selection);
    if ('ids' in target) {
      return Prisma.sql`
        SELECT selected.id AS entity_id, ${normalizedEmail} AS dedupe_key
        FROM jsonb_array_elements_text(${JSON.stringify(target.ids)}::jsonb) raw(value)
        CROSS JOIN LATERAL (SELECT raw.value::uuid AS id) selected
        LEFT JOIN contacts c ON c.id = selected.id AND c.account_id = ${accountId}::uuid
      `;
    }
    const filter = contactFilter.parse(target.filter);
    return Prisma.sql`
      SELECT c.id AS entity_id, ${normalizedEmail} AS dedupe_key
      FROM contacts c
      WHERE c.account_id = ${accountId}::uuid
      ${filter.status === undefined ? Prisma.empty : Prisma.sql`AND c.status = ${filter.status}`}
      ${filter.minAge === undefined ? Prisma.empty : Prisma.sql`AND c.age >= ${filter.minAge}`}
      ${filter.maxAge === undefined ? Prisma.empty : Prisma.sql`AND c.age <= ${filter.maxAge}`}
    `;
  },
};

export const contactChanges = z.strictObject({
  name: z.string().trim().min(1).max(120)
    .refine((value) => !value.includes('\u0000') && value.isWellFormed()).optional(),
  email: z.string().trim().max(254).pipe(z.email()).nullable().optional(),
  age: age.optional(),
  status: status.optional(),
}).refine((value) => Object.keys(value).length > 0);

export const updateContacts: ActionHandler = {
  changesSchema: contactChanges,
  async apply(tx, accountId, entityIds, changes) {
    const patch = contactChanges.parse(changes);
    const assignments: Prisma.Sql[] = [];
    if (patch.name !== undefined) assignments.push(Prisma.sql`name = ${patch.name}`);
    if (patch.email !== undefined) assignments.push(Prisma.sql`email = ${patch.email}`);
    if (patch.age !== undefined) assignments.push(Prisma.sql`age = ${patch.age}`);
    if (patch.status !== undefined) assignments.push(Prisma.sql`status = ${patch.status}`);
    const hits = await tx.$queryRaw<{ id: string }[]>`
      WITH locked AS MATERIALIZED (
        SELECT id FROM contacts
        WHERE account_id = ${accountId}::uuid
          AND id IN (SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(entityIds)}::jsonb))
        ORDER BY id
        FOR NO KEY UPDATE
      )
      UPDATE contacts c SET ${Prisma.join(assignments)}
      FROM locked WHERE c.id = locked.id AND c.account_id = ${accountId}::uuid
      RETURNING c.id
    `;
    return new Set(hits.map(({ id }) => id));
  },
};

export function buildRegistry() {
  return new Registry().register('contact', contactAdapter, { update: updateContacts });
}
