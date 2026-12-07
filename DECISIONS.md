# Design decisions

- The API and worker share TypeScript and Prisma with independent process entry points. NestJS serves HTTP and BullMQ carries work identifiers.
- A PostgreSQL batch row doubles as its own outbox record. It remains eligible for periodic publication until the worker durably finishes it. Scheduled and delayed work use PostgreSQL time.
- The account limiter uses PostgreSQL row serialization and a weighted admission ledger. This differs from the proposed Redis Lua implementation and preserves the cap through Redis restarts or loss. The PDF leaves the implementation open.
- API tenancy comes from a demo header. Production must derive the account from an authenticated principal and check permission to run bulk operations.
- Keep Prisma 6 for the compatible generated client and migration tooling. Move its CLI to development dependencies and pin patched versions of its configuration dependencies. Pin the patched Zod version for request validation.
- Stream progress snapshots over SSE with a bounded lifetime and keep the stats endpoint as the polling fallback. Cancellation and linked retries would add durable state transitions and were omitted for release.
