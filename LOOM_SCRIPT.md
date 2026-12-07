# Loom walkthrough

Suggested duration is 6–8 minutes. Record a freshly seeded environment using Compose or the direct Node setup in the README. Hide terminal tabs that contain connection strings. Open the files below before starting.

## 0:00–1:00 | Start with the contract

Show [README.md](README.md). Explain that a client submits a contact update once, expects HTTP 202 with an action ID, and tracks progress and outcomes using that ID. Point out where the account comes from in the local demo and how production authentication would supply it.

```sh
docker compose ps
curl http://127.0.0.1:3000/health
npm run demo
```

Run the demo with the seeded services already up. If you want to show the request and headers separately, open the Postman collection and run the filtered create, replay, stats, and log requests in order. Use the collection run on a fresh seed if earlier demo updates changed the ACTIVE sample.

Spend about 20 seconds on the container setup. Point to [compose.yaml](compose.yaml).

> “I chose Docker Compose so a reviewer can bring up the API, worker, PostgreSQL, Redis, and database migrations from one file with a documented command. Podman is also a viable container engine. Its Compose command delegates to an external provider, so I documented one setup path for reviewers.”

The Compose file passed configuration validation. The live Windows demo used direct Node processes with local PostgreSQL and Redis. [Docker Compose docs](https://docs.docker.com/compose/) · [Podman Compose docs](https://docs.podman.io/en/latest/markdown/podman-compose.1.html)

For the direct setup in VS Code PowerShell, use your API port in the health URL and run `npm.cmd run demo` from the project root. The demo sends four contact IDs, including one intentionally missing ID. Explain that 100% progress means all four have outcomes. The expected result is three successful updates and one `NOT_FOUND` in the filtered log.

## 1:00–2:30 | Trace the request

Open [src/api.ts](src/api.ts) and [src/action-service.ts](src/action-service.ts). Show route validation, account-scoped reads, and the transaction inserting the action plus ordinal-zero work. Explain why the same idempotency key and normalized payload replay, and why changing the payload returns 409.

Open [src/contact.ts](src/contact.ts). Show the account predicate and parameterized SQL, then demonstrate how to create a filtered action that updates the same field used by its filter. Explain that the snapshot freezes its membership during preparation.

Spend about 25 seconds on why we chose Prisma. Point to `findFirst()` in `BulkActionService.get()`, then to the parameterized bulk update in `updateContacts.apply()`.

> “I chose Prisma for typed everyday queries and migration tooling. For the bulk worker, I still write parameterized SQL through Prisma so I can control row locks and update a batch in one operation. PostgreSQL commits the contact changes and their results together. I could build the same design with `pg`, with more handwritten SQL for routine queries and separate tooling for types and migrations.”

## 2:30–4:00 | Explain batching and restart recovery

Open [src/work.ts](src/work.ts) and [src/worker.ts](src/worker.ts), then use the README sequence diagram. Follow `dueWork`, `claim`, `prepare`, and `countAndFinish`. Explain the difference between losing an enqueue before delivery and losing an acknowledgment after commit. Show how reconciliation, the lease token, and the terminal check handle each case.

```sh
docker compose up -d --scale worker=2
docker compose ps
docker compose logs --tail 30 worker
```

Show worker replicas and structured events. For a direct local run, use [BENCHMARK.md](BENCHMARK.md) to show the measured batch split across two workers. A small demonstration may use just one replica for a single batch.

## 4:00–5:30 | Show the optional features

Open the scheduled example in [the Postman collection](postman/Shipmnts.postman_collection.json), submit it and show `SCHEDULED` and its UTC timestamp. Point out that PostgreSQL owns the due time. Show the deduplication window in `prepare` and the rate-ledger check in `reserve`. Explain why the limiter counts attempts, how a rejected reservation is deferred, and why losing Redis does not reset admissions.

## 5:30–7:00 | Cover evidence and limitations

Open [REQUIREMENTS.md](REQUIREMENTS.md), [VERIFICATION.md](VERIFICATION.md) and [BENCHMARK.md](BENCHMARK.md). State the recorded dataset sizes, worker settings and measured throughput exactly as shown. Walk through the crash-before-commit rollback assertions and the crash-after-commit canary in [test/integration.test.js](test/integration.test.js). Explain what remains to measure at production scale and where retention and authenticated tenancy fit.
