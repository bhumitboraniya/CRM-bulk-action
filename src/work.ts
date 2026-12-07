import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { intEnv, log } from './config';
import { PermanentWorkError, Registry } from './registry';

export const settings = {
  rateLimit: intEnv('RATE_LIMIT', 10000, 1, 1_000_000),
  rateWindow: intEnv('RATE_WINDOW_MS', 60000, 100, 3_600_000),
  batchSize: intEnv('BATCH_SIZE', 500, 1, 2000),
  dispatchInterval: intEnv('DISPATCH_INTERVAL_MS', 500, 20, 60000),
  redispatch: intEnv('REDISPATCH_MS', 15000, 100, 300000),
  lease: intEnv('WORK_LEASE_MS', 45000, 500, 300000),
  maxAttempts: intEnv('WORK_MAX_ATTEMPTS', 4, 1, 10),
  retryBase: intEnv('RETRY_BASE_MS', 500, 20, 60000),
  concurrency: intEnv('WORKER_CONCURRENCY', 4, 1, 32),
};
const batchSize = Math.min(settings.batchSize, settings.rateLimit);
const isTest = process.env.NODE_ENV === 'test';

interface WorkRow {
  id: bigint;
  action_id: string;
  account_id: string;
  ordinal: number;
  size: number;
  attempts: number;
  finished_at: Date | null;
  available: boolean;
  claim_token: string | null;
  leased: boolean;
}

type Outcome = { success: number; failed: number; skipped: number };
type Claim = { kind: 'claimed'; work: WorkRow; token: string } | { kind: 'noop'; actionId?: string };

export function safeErrorCode(error: unknown) {
  if (error instanceof Prisma.PrismaClientKnownRequestError) return error.code;
  return 'UNEXPECTED';
}

function permanentError(error: unknown): string | undefined {
  if (error instanceof PermanentWorkError) return error.code;
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    // Only known deterministic database constraints fail immediately.
    const state = typeof error.meta?.code === 'string' ? error.meta.code : '';
    if (['23502', '23514', '22001', '22003'].includes(state)) return 'CONSTRAINT_VIOLATION';
  }
  return undefined;
}

export class WorkEngine {
  constructor(private readonly db: PrismaClient, private readonly registry: Registry) {}

  async dueWork(): Promise<string[]> {
    const rows = await this.db.$queryRaw<{ id: bigint }[]>`
      WITH ready AS (
        SELECT id FROM bulk_action_batches
        WHERE finished_at IS NULL AND next_dispatch_at <= statement_timestamp()
          AND available_at <= statement_timestamp()
          AND (lease_until IS NULL OR lease_until <= statement_timestamp())
        ORDER BY next_dispatch_at, id
        LIMIT 128 FOR UPDATE SKIP LOCKED
      )
      UPDATE bulk_action_batches b
      SET next_dispatch_at = statement_timestamp() + ${settings.redispatch}::int * interval '1 millisecond'
      FROM ready WHERE b.id = ready.id RETURNING b.id
    `;
    return rows.map(({ id }) => String(id));
  }

  async dispatchFailed(ids: string[]) {
    await this.db.$executeRaw`
      UPDATE bulk_action_batches
      SET next_dispatch_at = LEAST(next_dispatch_at, statement_timestamp() + interval '1 second')
      WHERE id IN (SELECT value::bigint FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))
        AND finished_at IS NULL
    `;
  }

  async process(id: string) {
    if (!/^[1-9][0-9]{0,18}$/.test(id)) return;
    const claim = await this.claim(id);
    if (claim.kind === 'noop') {
      if (claim.actionId) log('batch_noop', { actionId: claim.actionId, batchId: id });
      return;
    }
    const { work, token } = claim;
    try {
      if (isTest && work.ordinal > 0) {
        const stall = intEnv('TEST_BATCH_DELAY_MS', 0, 0, 10000);
        if (stall) await delay(stall);
      }
      const committed = await this.db.$transaction(async (tx) => {
        const current = await this.lock(tx, id);
        if (!current || current.finished_at || current.claim_token !== token) return false;
        if (work.ordinal === 0) {
          await this.prepare(tx, work);
        } else {
          this.injectBatchFailure(work.attempts);
          await this.apply(tx, work);
          if (isTest && process.env.TEST_WORKER_CRASH === 'before-commit') process.exit(91);
        }
        return true;
      }, { timeout: work.ordinal === 0 ? 120_000 : 30_000 });
      if (!committed) return;
      if (work.ordinal > 0 && isTest && process.env.TEST_WORKER_CRASH === 'after-commit') process.exit(91);
      log(work.ordinal === 0 ? 'action_prepared' : 'batch_committed', {
        actionId: work.action_id, batchId: id, rssBytes: process.memoryUsage.rss(),
      });
    } catch (error) {
      const code = permanentError(error);
      log('work_error', { actionId: work.action_id, batchId: id, code: code ?? safeErrorCode(error) });
      await this.recordFailure(id, token, code);
    }
  }

  private async lock(tx: Prisma.TransactionClient, id: string): Promise<WorkRow | undefined> {
    const [work] = await tx.$queryRaw<WorkRow[]>`
      SELECT b.id, b.action_id, a.account_id, b.ordinal, b.size, b.attempts, b.finished_at, b.claim_token,
        b.available_at <= clock_timestamp() AS available,
        COALESCE(b.lease_until > clock_timestamp(), false) AS leased
      FROM bulk_action_batches b JOIN bulk_actions a ON a.id = b.action_id
      WHERE b.id = ${id}::bigint FOR UPDATE OF b
    `;
    return work;
  }

  private async claim(id: string): Promise<Claim> {
    return this.db.$transaction(async (tx) => {
      const work = await this.lock(tx, id);
      if (!work) return { kind: 'noop' };
      if (work.finished_at) return { kind: 'noop', actionId: work.action_id };
      if (!work.available || work.leased) return { kind: 'noop' };
      if (work.attempts >= settings.maxAttempts) {
        await this.fail(tx, work, 'RETRIES_EXHAUSTED');
        return { kind: 'noop' };
      }
      if (work.ordinal > 0) {
        if (work.size > settings.rateLimit) {
          await this.fail(tx, work, 'BATCH_EXCEEDS_RATE_LIMIT');
          return { kind: 'noop' };
        }
        if (!await this.reserve(tx, work)) return { kind: 'noop' };
      } else {
        await tx.$executeRaw`
          UPDATE bulk_actions SET status = 'PREPARING', started_at = COALESCE(started_at, clock_timestamp())
          WHERE id = ${work.action_id}::uuid
        `;
      }
      const token = randomUUID();
      await tx.$executeRaw`
        UPDATE bulk_action_batches SET attempts = attempts + 1, claim_token = ${token}::uuid,
          lease_until = clock_timestamp() + ${settings.lease}::int * interval '1 millisecond'
        WHERE id = ${work.id}
      `;
      return { kind: 'claimed', token, work: { ...work, attempts: work.attempts + 1 } };
    });
  }

  private async reserve(tx: Prisma.TransactionClient, work: WorkRow) {
    // NO KEY UPDATE serializes admissions and remains compatible with account FK checks.
    await tx.$queryRaw`SELECT id FROM accounts WHERE id = ${work.account_id}::uuid FOR NO KEY UPDATE`;
    const expiry = Prisma.sql`statement_timestamp() - ${settings.rateWindow}::int * interval '1 millisecond'`;
    await tx.$executeRaw`
      DELETE FROM rate_reservations WHERE account_id = ${work.account_id}::uuid AND admitted_at <= ${expiry}
    `;
    const [usage] = await tx.$queryRaw<{ used: number }[]>`
      SELECT COALESCE(sum(weight), 0)::int AS used FROM rate_reservations WHERE account_id = ${work.account_id}::uuid
    `;
    if (usage.used + work.size > settings.rateLimit) {
      const needed = usage.used + work.size - settings.rateLimit;
      await tx.$executeRaw`
        WITH expiries AS (
          SELECT admitted_at, sum(weight) OVER (ORDER BY admitted_at, id) AS freed
          FROM rate_reservations WHERE account_id = ${work.account_id}::uuid
        ), due AS (
          SELECT min(admitted_at) + ${settings.rateWindow}::int * interval '1 millisecond' AS at
          FROM expiries WHERE freed >= ${needed}
        )
        UPDATE bulk_action_batches SET available_at = GREATEST(clock_timestamp() + interval '10 milliseconds', due.at),
          next_dispatch_at = GREATEST(clock_timestamp() + interval '10 milliseconds', due.at),
          claim_token = NULL, lease_until = NULL
        FROM due WHERE id = ${work.id}
      `;
      return false;
    }
    await tx.$executeRaw`
      INSERT INTO rate_reservations (account_id, admitted_at, weight)
      VALUES (${work.account_id}::uuid, clock_timestamp(), ${work.size})
    `;
    return true;
  }

  private async prepare(tx: Prisma.TransactionClient, work: WorkRow) {
    const action = await tx.bulkAction.findUniqueOrThrow({ where: { id: work.action_id } });
    const registration = this.registry.resolve(action.entity, action.action);
    if (!registration) throw new PermanentWorkError('UNSUPPORTED_ACTION');
    const selectable = registration.adapter.selectable(action.accountId, action.selection);
    const ranked = action.deduplicateByEmail
      ? Prisma.sql`SELECT entity_id, CASE WHEN dedupe_key IS NOT NULL AND
          row_number() OVER (PARTITION BY dedupe_key ORDER BY entity_id) > 1
          THEN 'DUPLICATE_EMAIL' END AS skip_reason FROM selected`
      : Prisma.sql`SELECT entity_id, NULL::text AS skip_reason FROM selected`;
    const count = await tx.$executeRaw`
      WITH selected AS (${selectable}), ranked AS (${ranked})
      INSERT INTO bulk_action_items (action_id, entity_id, batch_ordinal, status, skip_reason)
      SELECT ${work.action_id}::uuid, entity_id,
        ((row_number() OVER (ORDER BY entity_id) - 1) / ${batchSize}::int + 1)::int,
        'PENDING', skip_reason FROM ranked
    `;
    if (count) {
      await tx.$executeRaw`
        INSERT INTO bulk_action_batches (action_id, ordinal, size, available_at, next_dispatch_at)
        SELECT ${work.action_id}::uuid, seq, LEAST(${batchSize}::int, ${count}::int - (seq - 1) * ${batchSize}::int),
          statement_timestamp(), statement_timestamp()
        FROM generate_series(1, ${Math.ceil(count / batchSize)}::int) AS seq
      `;
    }
    await tx.$executeRaw`
      UPDATE bulk_actions SET total = ${count}, prepared_at = clock_timestamp(),
        status = CASE WHEN ${count}::int = 0 THEN 'COMPLETED' ELSE 'PROCESSING' END,
        finished_at = CASE WHEN ${count}::int = 0 THEN clock_timestamp() ELSE NULL END
      WHERE id = ${work.action_id}::uuid
    `;
    await this.finish(tx, work.id);
  }

  private async apply(tx: Prisma.TransactionClient, work: WorkRow) {
    const action = await tx.bulkAction.findUniqueOrThrow({
      where: { id: work.action_id },
      select: { entity: true, action: true, changes: true },
    });
    const registration = this.registry.resolve(action.entity, action.action);
    if (!registration) throw new PermanentWorkError('UNSUPPORTED_ACTION');
    const items = await tx.actionItem.findMany({
      where: { actionId: work.action_id, batchOrdinal: work.ordinal, status: 'PENDING' },
      select: { entityId: true, skipReason: true },
      take: work.size + 1,
    });
    if (items.length !== work.size) throw new PermanentWorkError('BATCH_SIZE_MISMATCH');
    const targets = items.filter((item) => item.skipReason === null).map((item) => item.entityId);
    const updated = targets.length
      ? await registration.handler.apply(tx, work.account_id, targets, action.changes)
      : new Set<string>();
    const outcomes = items.map(({ entityId, skipReason }) => ({
      entity_id: entityId,
      status: skipReason ? 'SKIPPED' : updated.has(entityId) ? 'SUCCESS' : 'FAILED',
      error_code: skipReason ?? (updated.has(entityId) ? null : 'NOT_FOUND'),
    }));
    const counts: Outcome = { success: 0, failed: 0, skipped: 0 };
    for (const item of outcomes) {
      if (item.status === 'SUCCESS') counts.success++;
      else if (item.status === 'FAILED') counts.failed++;
      else counts.skipped++;
    }
    await tx.$executeRaw`
      UPDATE bulk_action_items i SET status = result.status, error_code = result.error_code,
        processed_at = clock_timestamp()
      FROM jsonb_to_recordset(${JSON.stringify(outcomes)}::jsonb) AS result(entity_id uuid, status text, error_code text)
      WHERE i.action_id = ${work.action_id}::uuid AND i.batch_ordinal = ${work.ordinal} AND i.entity_id = result.entity_id
    `;
    await this.countAndFinish(tx, work, counts);
  }

  private async recordFailure(id: string, token: string, errorCode: string | undefined) {
    await this.db.$transaction(async (tx) => {
      const work = await this.lock(tx, id);
      if (!work || work.finished_at || work.claim_token !== token) return;
      if (errorCode || work.attempts >= settings.maxAttempts) {
        await this.fail(tx, work, errorCode ?? 'RETRIES_EXHAUSTED');
      } else {
        const backoff = Math.min(settings.retryBase * 2 ** (work.attempts - 1), 60_000);
        await tx.$executeRaw`
          UPDATE bulk_action_batches SET available_at = statement_timestamp() + ${backoff}::int * interval '1 millisecond',
            next_dispatch_at = statement_timestamp() + ${backoff}::int * interval '1 millisecond',
            claim_token = NULL, lease_until = NULL
          WHERE id = ${work.id}
        `;
      }
    });
  }

  private async fail(tx: Prisma.TransactionClient, work: WorkRow, errorCode: string) {
    if (work.ordinal === 0) {
      await tx.$executeRaw`
        UPDATE bulk_actions SET status = 'FAILED', error_code = ${errorCode}, finished_at = clock_timestamp()
        WHERE id = ${work.action_id}::uuid
      `;
      await this.finish(tx, work.id);
      return;
    }
    const [counts] = await tx.$queryRaw<Outcome[]>`
      WITH finished AS (
        UPDATE bulk_action_items SET status = CASE WHEN skip_reason IS NULL THEN 'FAILED' ELSE 'SKIPPED' END,
          error_code = COALESCE(skip_reason, ${errorCode}), processed_at = clock_timestamp()
        WHERE action_id = ${work.action_id}::uuid AND batch_ordinal = ${work.ordinal} AND status = 'PENDING'
        RETURNING status
      )
      SELECT 0::int AS success, count(*) FILTER (WHERE status = 'FAILED')::int AS failed,
        count(*) FILTER (WHERE status = 'SKIPPED')::int AS skipped FROM finished
    `;
    await this.countAndFinish(tx, work, counts);
  }

  private async countAndFinish(tx: Prisma.TransactionClient, work: WorkRow, counts: Outcome) {
    const { success, failed, skipped } = counts;
    const count = success + failed + skipped;
    await tx.$executeRaw`
      UPDATE bulk_actions SET success = success + ${success}, failed = failed + ${failed}, skipped = skipped + ${skipped},
        status = CASE WHEN success + failed + skipped + ${count}::int = total
          THEN CASE WHEN failed + ${failed}::int = 0 THEN 'COMPLETED' ELSE 'COMPLETED_WITH_ERRORS' END
          ELSE status END,
        finished_at = CASE WHEN success + failed + skipped + ${count}::int = total THEN clock_timestamp() ELSE finished_at END
      WHERE id = ${work.action_id}::uuid
    `;
    await this.finish(tx, work.id);
  }

  private async finish(tx: Prisma.TransactionClient, id: bigint) {
    await tx.$executeRaw`
      UPDATE bulk_action_batches SET finished_at = clock_timestamp(), claim_token = NULL, lease_until = NULL
      WHERE id = ${id}
    `;
  }

  private injectBatchFailure(attempt: number) {
    if (!isTest) return;
    const mode = process.env.TEST_FAIL_BATCH;
    if (mode === 'permanent') throw new PermanentWorkError('BATCH_FAILED');
    if (mode === 'transient' || (mode === 'once' && attempt === 1)) throw new Error('Injected transient failure');
  }
}
