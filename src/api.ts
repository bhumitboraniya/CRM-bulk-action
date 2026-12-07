import 'reflect-metadata';
import {
  ArgumentsHost, Body, Catch, Controller, ExceptionFilter, Get, Headers, HttpCode, HttpException,
  Module, OnModuleDestroy, Param, Post, Query, Res, ServiceUnavailableException, Sse,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Prisma, PrismaClient } from '@prisma/client';
import { resolve } from 'node:path';
import { catchError, concat, exhaustMap, map, of, takeUntil, takeWhile, timer } from 'rxjs';
import { intEnv, log } from './config';
import {
  actionListSchema, actionView, BulkActionService, contactListSchema, idempotencySchema,
  logListSchema, statsView, validate,
} from './action-service';
import { buildRegistry } from './contact';
import { DashboardController, DashboardService } from './dashboard';
import { uuid } from './registry';

const dashboardEnabled = process.env.DEMO_DASHBOARD === '1';

class Database extends PrismaClient implements OnModuleDestroy {
  async onModuleDestroy() { await this.$disconnect(); }
}

@Controller()
class HealthController {
  constructor(private readonly db: Database) {}

  @Get('health')
  async health() {
    try {
      await this.db.$queryRaw`SELECT 1`;
      return { status: 'ok' };
    } catch {
      throw new ServiceUnavailableException('Database unavailable');
    }
  }
}

@Controller('contacts')
class ContactsController {
  constructor(private readonly actions: BulkActionService) {}

  @Get()
  list(@Headers('x-account-id') account: unknown, @Query() query: unknown) {
    return this.actions.contacts(validate(uuid, account), validate(contactListSchema, query));
  }
}

@Controller('bulk-actions')
class ActionsController {
  constructor(private readonly actions: BulkActionService) {}

  @Post()
  @HttpCode(202)
  async create(
    @Headers('x-account-id') account: unknown, @Headers('idempotency-key') key: unknown,
    @Body() body: unknown, @Res({ passthrough: true }) response: { setHeader(name: string, value: string): void },
  ) {
    const result = await this.actions.create(validate(uuid, account), validate(idempotencySchema, key), body);
    if (result.replay) response.setHeader('X-Idempotent-Replay', 'true');
    response.setHeader('Location', '/bulk-actions/' + result.action.id);
    return result.action;
  }

  @Get()
  list(@Headers('x-account-id') account: unknown, @Query() query: unknown) {
    return this.actions.list(validate(uuid, account), validate(actionListSchema, query));
  }

  @Get(':id')
  async get(@Headers('x-account-id') account: unknown, @Param('id') id: unknown) {
    return actionView(await this.actions.get(validate(uuid, account), validate(uuid, id)));
  }

  @Get(':id/stats')
  async stats(@Headers('x-account-id') account: unknown, @Param('id') id: unknown) {
    return statsView(await this.actions.get(validate(uuid, account), validate(uuid, id)));
  }

  @Sse(':id/events')
  async events(@Headers('x-account-id') account: unknown, @Param('id') id: unknown) {
    const accountId = validate(uuid, account);
    const actionId = validate(uuid, id);
    const initial = await this.actions.get(accountId, actionId);
    const updates = timer(1000, 1000).pipe(exhaustMap(() => this.actions.get(accountId, actionId)));
    return concat(of(initial), updates).pipe(
      takeWhile(({ status }) => !['COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED'].includes(status), true),
      takeUntil(timer(120_000)),
      map((action) => ({ type: 'progress', data: statsView(action) })),
      catchError(() => of({ type: 'unavailable', data: { message: 'Progress unavailable' } })),
    );
  }

  @Get(':id/logs')
  logs(@Headers('x-account-id') account: unknown, @Param('id') id: unknown, @Query() query: unknown) {
    return this.actions.logs(validate(uuid, account), validate(uuid, id), validate(logListSchema, query));
  }
}

@Catch()
class SafeErrors implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse();
    if (error instanceof Error && 'type' in error && error.type === 'entity.too.large') {
      response.status(413).json({ statusCode: 413, message: 'Request body too large' });
      return;
    }
    if (error instanceof HttpException) {
      const status = error.getStatus();
      const payload = error.getResponse();
      const message = status === 400 ? 'Invalid request' : 'Request rejected';
      // Only the actions' validated field paths/codes can appear in a 400 payload.
      if (typeof payload === 'object' && 'fields' in payload) {
        response.status(status).json({ statusCode: status, ...payload });
      } else {
        response.status(status).json({ statusCode: status, message });
      }
      return;
    }
    const code = error instanceof Prisma.PrismaClientKnownRequestError ? error.code
      : error instanceof Prisma.PrismaClientInitializationError ? error.errorCode : undefined;
    log('api_error', { code });
    if (code && ['P1001', 'P1002', 'P1017', 'P2024'].includes(code)) {
      response.status(503).json({ statusCode: 503, message: 'Database unavailable' });
      return;
    }
    response.status(500).json({ statusCode: 500, message: 'Internal server error' });
  }
}

@Module({
  controllers: [HealthController, ContactsController, ActionsController, ...(dashboardEnabled ? [DashboardController] : [])],
  providers: [
    Database,
    { provide: BulkActionService, inject: [Database], useFactory: (db: Database) => new BulkActionService(db, buildRegistry()) },
    ...(dashboardEnabled ? [{
      provide: DashboardService, inject: [Database], useFactory: (db: Database) => new DashboardService(db),
    }] : []),
  ],
})
class ApiModule {}

async function main() {
  const port = intEnv('PORT', 3000, 0, 65535);
  const app = await NestFactory.create<NestExpressApplication>(ApiModule, { logger: false, abortOnError: false });
  if (dashboardEnabled) {
    app.useStaticAssets(resolve(__dirname, '../dashboard'), {
      prefix: '/dashboard/',
      setHeaders(response) {
        response.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
        response.setHeader('X-Content-Type-Options', 'nosniff');
      },
    });
  }
  app.useGlobalFilters(new SafeErrors());
  app.enableShutdownHooks();
  await app.listen(port, process.env.HOST ?? '0.0.0.0');
  process.on('message', (message) => {
    if (message === 'shutdown' && process.send) void app.close().then(() => process.disconnect());
  });
  const address = app.getHttpServer().address() as { port: number };
  log('api_ready', { port: address.port });
}

main().catch(() => {
  log('api_start_failed');
  process.exitCode = 1;
});
