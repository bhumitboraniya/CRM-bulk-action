import { Controller, Get, Headers, NotFoundException, Param } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import Redis from 'ioredis';
import { validate } from './action-service';
import { intEnv } from './config';
import { uuid } from './registry';

async function checkRedis() {
  let client: Redis | undefined;
  try {
    client = new Redis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', {
      lazyConnect: true, connectTimeout: 1200, commandTimeout: 1200,
      maxRetriesPerRequest: 0, retryStrategy: () => null,
    });
    client.on('error', () => {});
    await client.connect();
    return await client.ping() === 'PONG';
  } catch {
    return false;
  } finally {
    client?.disconnect();
  }
}

export class DashboardService {
  constructor(private readonly db: PrismaClient) {}

  async overview(account: string) {
    const limit = intEnv('RATE_LIMIT', 10000, 1, 1_000_000);
    const windowMs = intEnv('RATE_WINDOW_MS', 60000, 100, 3_600_000);
    const [counts, reservations, redisOnline] = await Promise.all([
      this.db.$queryRaw<{ status: string; count: number }[]>`
        SELECT status, count(*)::int AS count FROM bulk_actions
        WHERE account_id = ${account}::uuid GROUP BY status
      `,
      this.db.$queryRaw<{ used: number; nextExpiryAt: Date | null }[]>`
        SELECT COALESCE(sum(weight), 0)::int AS used,
          min(admitted_at) + ${windowMs}::int * interval '1 millisecond' AS "nextExpiryAt"
        FROM rate_reservations WHERE account_id = ${account}::uuid
          AND admitted_at > statement_timestamp() - ${windowMs}::int * interval '1 millisecond'
      `,
      checkRedis(),
    ]);
    return {
      counts: Object.fromEntries(counts.map(({ status, count }) => [status, count])),
      quota: { ...reservations[0], limit, windowMs },
      services: { postgres: true, redis: redisOnline },
    };
  }

  async batches(account: string, id: string) {
    const [row] = await this.db.$queryRaw<{
      total: number; finished: number; leased: number; delayed: number; retries: number;
    }[]>`
      SELECT count(b.id)::int AS total,
        count(*) FILTER (WHERE b.finished_at IS NOT NULL)::int AS finished,
        count(*) FILTER (WHERE b.finished_at IS NULL AND b.lease_until > statement_timestamp())::int AS leased,
        count(*) FILTER (WHERE b.finished_at IS NULL
          AND (b.lease_until IS NULL OR b.lease_until <= statement_timestamp())
          AND b.available_at > statement_timestamp())::int AS delayed,
        COALESCE(sum(greatest(b.attempts - 1, 0)), 0)::int AS retries
      FROM bulk_actions a LEFT JOIN bulk_action_batches b ON a.id = b.action_id AND b.ordinal > 0
      WHERE a.account_id = ${account}::uuid AND a.id = ${id}::uuid
      GROUP BY a.id
    `;
    if (!row) throw new NotFoundException('Action not found');
    return { ...row, waiting: row.total - row.finished - row.leased - row.delayed };
  }
}

@Controller('dashboard')
export class DashboardController {
  constructor(private readonly dashboard: DashboardService) {}

  @Get('monitor')
  overview(@Headers('x-account-id') tenant: unknown) {
    return this.dashboard.overview(validate(uuid, tenant));
  }

  @Get('actions/:id/batches')
  batches(@Headers('x-account-id') tenant: unknown, @Param('id') id: unknown) {
    return this.dashboard.batches(validate(uuid, tenant), validate(uuid, id));
  }
}
