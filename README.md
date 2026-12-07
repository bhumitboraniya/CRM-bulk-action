# Shipmnts Bulk Action Platform

An API-only CRM service for applying multi-field updates to contacts in the background. It supports account-scoped selection, status and progress polling, per-contact outcomes, email deduplication, and scheduled execution. The API and workers share a TypeScript codebase using NestJS, PostgreSQL/Prisma, and Redis/BullMQ.

## Run locally with Docker Compose

Use Docker with the Compose plugin. Install Node 24 locally to run the demo and verification commands outside containers.

In the VS Code PowerShell terminal on Windows, use `npm.cmd` in place of `npm` if PowerShell blocks `npm.ps1`. Run `docker compose version` to check for Compose. The direct setup below works with local PostgreSQL and Redis.

```sh
docker compose up --build -d
docker compose ps
docker compose exec api npm run seed -- --count=100
curl http://127.0.0.1:3000/health
npm run demo
```

Compose waits for PostgreSQL before applying migrations. The API and worker start after migration, and the worker also requires a healthy Redis service. The seed creates synthetic data for account `00000000-0000-4000-8000-000000000001`. Use `docker compose up -d --scale worker=2` to add a worker replica. The API uses port 3000 by default. Set `API_HOST_PORT` and update `API_URL` or the Postman `baseUrl` if you change the host port. `docker compose down` stops services while keeping the named volumes.

### Run the Node processes directly

Start dedicated PostgreSQL and Redis instances, then copy [.env.example](.env.example) to `.env` and set `DATABASE_URL` and `REDIS_URL` to match. The example credentials are for local development. Run the API and worker commands in separate terminals.

```sh
npm ci
npm run db:generate
npm run db:migrate
npm run build
npm run seed -- --count=100
npm run start:api
npm run start:worker
```

## Optional local dashboard

Set `DEMO_DASHBOARD=1` in your local `.env` and restart the API. Open `http://127.0.0.1:3000/dashboard/` using your configured API port. For Compose, use the same flag before starting the API service. Keep the dashboard on a trusted local network with synthetic demo data.

The dashboard submits the same bulk update requests as Postman, refreshes action status and batch counts, shows rolling account quota and service connectivity, and lets you filter logs and inspect contacts. Processing time and average processing rate use the interval from snapshot creation to completion or the latest refresh. The batch view reports durable claim state. Redis reachability describes the API's connection to Redis. With the dashboard enabled, the two diagnostic reads are `GET /dashboard/monitor` and `GET /dashboard/actions/:id/batches`. Both use the same demo account header as the assignment API. The API and Postman workflows remain available with the dashboard disabled.

## API

Send `x-account-id` on every request except `GET /health`. The demo header is trusted account selection. Before deploying this service, authenticate at the API boundary, derive tenant scope from verified membership, and authorize bulk-update access. Expose the contact listing only to callers allowed to view those fields.

| Method and path | Purpose | Query parameters |
| --- | --- | --- |
| `GET /health` | API readiness and PostgreSQL connectivity | |
| `GET /contacts` | Inspect a page of contacts for the selected account | `limit`, `cursor` |
| `GET /bulk-actions` | List actions newest first | `limit`, `cursor`, `status` |
| `POST /bulk-actions` | Accept an update and return HTTP 202 and a `Location` header | |
| `GET /bulk-actions/:id` | Read action details and lifecycle timestamps | |
| `GET /bulk-actions/:id/stats` | Read current outcome counts and progress | |
| `GET /bulk-actions/:id/logs` | Inspect entity outcomes | `limit`, `cursor`, `status` |
| `GET /bulk-actions/:id/events` | Stream progress snapshots as server-sent events | |

Lists return `{ "items": [], "nextCursor": null }`. The default limit is 50 and the maximum is 200. Pass `nextCursor` back unchanged with the same filter to continue. A changing status filter can move items into or out of an ongoing traversal. For a complete outcome audit, page after the action reaches a terminal status.

Use one selection form per request. A filter accepts `status`, `minAge`, and `maxAge`. An empty filter selects the account's contacts. An explicit selection such as `{"ids":["00000000-0000-4000-8000-00000000a001"]}` accepts 1–2,000 UUIDs, normalizes case and collapses repeats. Changes may contain a trimmed, nonempty `name` up to 120 characters, a valid `email` up to 254 characters or `null` to clear it, integer `age` from 0 through 130, and `status` of `ACTIVE`, `INACTIVE`, or `ARCHIVED`. Omitted fields retain their values. At least one change is required.

```http
POST /bulk-actions
Content-Type: application/json
x-account-id: 00000000-0000-4000-8000-000000000001
Idempotency-Key: demo-update-v1

{
  "entity": "contact",
  "action": "update",
  "selection": { "filter": { "status": "ACTIVE", "minAge": 18 } },
  "changes": { "name": "Demo contact", "age": 42, "status": "INACTIVE" },
  "deduplicateByEmail": true
}
```

Poll the returned action ID at `/bulk-actions/:id/stats`. Inspect failures with `/bulk-actions/:id/logs?status=FAILED&limit=50`. Log status accepts `PENDING`, `SUCCESS`, `FAILED`, and `SKIPPED`. Each item includes its entity ID, status, safe error code when applicable, and processing timestamp. Unknown or other-account action IDs return 404. An explicit contact ID unavailable to the account is recorded as `FAILED / NOT_FOUND` regardless of whether the ID exists elsewhere.

For streaming use `curl -N -H "x-account-id: 00000000-0000-4000-8000-000000000001" http://127.0.0.1:3000/bulk-actions/<action-id>/events`. Replace `<action-id>` with the returned ID. The stream sends a current snapshot and refreshes it about once per second. A terminal event closes the stream. After two minutes, reconnect for a new snapshot or fall back to polling. Use one stream per watched action.

An optional `Idempotency-Key` lets callers repeat the same normalized request within an account. Replay returns the existing action with HTTP 202 and `X-Idempotent-Replay: true`. A different normalized request using the same account and key returns HTTP 409. Invalid input returns HTTP 400 and a body over 100 KiB returns HTTP 413.

Import [the collection](postman/Shipmnts.postman_collection.json) and [local environment](postman/Local.postman_environment.json) into Postman. Run the requests in order against a freshly seeded demonstration account. The collection stores the created action ID and the cursors it uses for subsequent requests. From the repository root, a Newman run uses the same assertions.

```sh
npm exec --yes --package newman@6.2.1 -- newman run postman/Shipmnts.postman_collection.json -e postman/Local.postman_environment.json --delay-request 250 --bail
```

## Architecture and lifecycle

```mermaid
flowchart LR
    Client -->|HTTP| API["NestJS API"]
    API -->|"Create and read transactions"| PG[("PostgreSQL<br/>actions, batches, outcomes, contacts, rate ledger")]
    Worker["Worker replicas<br/>dispatch and execute"] -->|"Claim due work and commit outcomes"| PG
    Worker -->|"Publish deterministic work IDs"| Redis[("Redis / BullMQ")]
    Redis -->|"Deliver work IDs"| Worker
```

```mermaid
stateDiagram-v2
    [*] --> SCHEDULED: future start
    [*] --> QUEUED: immediate or past start
    SCHEDULED --> PREPARING: due work claimed
    QUEUED --> PREPARING: work claimed
    PREPARING --> PROCESSING: nonempty snapshot
    PREPARING --> COMPLETED: empty snapshot
    PREPARING --> FAILED: terminal preparation error
    PROCESSING --> COMPLETED: all done, zero failures
    PROCESSING --> COMPLETED_WITH_ERRORS: all done, with failures
```

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    participant P as PostgreSQL
    participant R as BullMQ
    participant W as Worker
    C->>A: POST bulk action
    A->>P: Commit action and preparation batch
    A-->>C: 202 and action ID
    W->>P: Claim due outbox rows
    W->>R: Enqueue work IDs
    R->>W: Deliver preparation
    W->>P: Commit selection snapshot and bounded batches
    W->>P: Claim new due batches
    W->>R: Enqueue batch IDs
    R->>W: Deliver batch
    W->>P: Reserve account capacity and claim batch
    W->>P: Commit contact changes, logs, stats and batch completion
    W-->>R: Acknowledge
    C->>A: GET stats
    A->>P: Read committed counters
    A-->>C: Status and progress
```

The preparation transaction takes a statement snapshot of the selection. This happens when execution begins, including for scheduled actions. Updating a field used by the filter cannot change the saved membership. During preparation `total`, `remaining` and `progress` are null. Once the snapshot commits, `processed = success + failed + skipped`, `remaining = total - processed`, and progress is the integer percentage of terminal item outcomes. A completed empty snapshot has 100% progress.

Batches double as durable outbox entries. Replicas claim due rows with `FOR UPDATE SKIP LOCKED` and publish deterministic IDs. An unfinished row stays eligible for reconciliation even if publication was lost. PostgreSQL leases, claim tokens, and row locks guard execution. A retryable failure rolls back work and is retried with bounded backoff. An exhausted preparation becomes `FAILED`. An exhausted update batch records unsuccessful outcomes and contributes to `COMPLETED_WITH_ERRORS`. A crash after the database commit but before acknowledgment may redeliver the job. The completed batch then makes no further changes. Workers accept at-least-once delivery.

Each update batch uses a set-based contact update and writes item outcomes, counters, and batch completion in the same transaction. Missing contacts are handled individually. Accepted contact changes are checked against the model's constraints before execution. If a database constraint unexpectedly rejects the batch, the transaction rolls back and the affected items receive an error. Concurrent actions update only supplied fields. The last committed update wins on overlapping fields.

### Optional features

- **Account rate limit.** The default is 10,000 admitted entity attempts per account per rolling 60 seconds. One PostgreSQL account lock serializes weighted reservations across actions and workers. The batch size is the weight, including skipped and missing targets and retries. A rejected reservation delays the batch without spending an attempt. Redis restart or replacement preserves the PostgreSQL ledger. Run replicas that share a database with the same rate and queue configuration.
- **Email deduplication.** Enable `deduplicateByEmail` to compare the original selected emails after trimming and lowercasing. Among matching nonempty emails, the lowest UUID wins across the complete snapshot. Later matches receive `SKIPPED / DUPLICATE_EMAIL`, even if the update changes the winning email. Null and blank emails are independent.
- **Scheduling.** Set `scheduledAt` to an offset-bearing ISO 8601 timestamp such as `2026-12-07T11:30:00+05:30`, with up to three fractional second digits. The API returns timestamps in UTC. A future action is persisted and can begin only when the database considers it due. A past start is queued immediately. Actual start depends on available workers and queue capacity.

### Configuration

| Variable | Default or role |
| --- | --- |
| `DATABASE_URL` | Required PostgreSQL URL |
| `REDIS_URL` | `redis://127.0.0.1:6379` |
| `HOST`, `PORT` | API interface and port. The Node API defaults to `0.0.0.0:3000`. The example host config uses loopback. |
| `BATCH_SIZE`, `WORKER_CONCURRENCY` | 500 items per batch, capped by rate limit, and 4 concurrent jobs per replica |
| `RATE_LIMIT`, `RATE_WINDOW_MS` | 10,000 admitted attempts per 60,000 milliseconds per account |
| `DISPATCH_INTERVAL_MS`, `REDISPATCH_MS` | 500 millisecond poll interval and 15,000 millisecond redispatch interval |
| `WORK_LEASE_MS`, `WORK_MAX_ATTEMPTS`, `RETRY_BASE_MS` | 45,000 millisecond claim lease, 4 attempts, and 500 millisecond initial backoff |
| `QUEUE_PREFIX` | `shipmnts`. Use a separate PostgreSQL database and Redis namespace for isolated runs. |

## Testing and extending the service

```sh
npm run lint
npm run typecheck
npm run build
npm test
npm run test:integration
npm run benchmark -- --sizes=2000,10000 --workers=1,2 --samples=3
```

Run integration tests and benchmarks against a dedicated migrated PostgreSQL database and Redis instance. Build before running assertions. The benchmark launches its own API and workers and uses fresh synthetic account fixtures. See [benchmark results and methodology](BENCHMARK.md) and the [backend and Docker Compose verification run](https://github.com/bhumitboraniya/CRM-bulk-action/actions/runs/47812297966).

To extend the engine, implement an `EntityAdapter` for allowlisted filter validation and account-scoped SQL that yields `entity_id` and a nullable `dedupe_key`. Implement an `ActionHandler` that validates its changes and returns the updated IDs from a bounded batch, using the transaction and account ID provided. Register the pair in the shared composition in [src/contact.ts](src/contact.ts). The [registry contracts](src/registry.ts) separate entity logic from dispatch, retries and progress accounting. A synthetic handler and adapter registration are exercised in [test/unit.test.js](test/unit.test.js).

Action items grow with selected entities. Large snapshots can use PostgreSQL sort space and create WAL and index write pressure. Batches from the same action briefly serialize on the aggregate row. Admission checks serialize per account. Before a larger deployment, measure those bottlenecks, budget connection pools across replicas, define retention and deletion for action history and idempotency keys, and monitor recovery age and queue lag. See [BENCHMARK.md](BENCHMARK.md) for tested volumes.
