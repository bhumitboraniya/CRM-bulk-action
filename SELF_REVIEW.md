# Engineering self-review

Scope includes the original assignment, runtime invariants, release setup, and an independent read-only review. No external Antigravity review was run.

| Severity | Evidence and reproduction | Disposition |
|---|---|---|
| High | `npm audit --omit=dev --json` reported a high-severity advisory for the initially pinned Zod version. Prisma CLI's config dependencies also reported high advisories. | Fixed. Pinned updated Zod and Prisma CLI configuration dependencies. The clean install and migration passed. The production audit reported zero findings and the full dependency audit reported zero high or critical findings. |
| Medium | A POST with a JSON body over 100 KiB returned HTTP 500 in the local API. | Fixed and verified over HTTP. The body-parser size error returns 413. |
| Medium | PostgreSQL evaluates the initial counter check to UNKNOWN for total=NULL and success=1. PostgreSQL CHECK accepts UNKNOWN. | Fixed by a follow-up migration. The integration test required SQLSTATE 23514 for the inconsistent write on a scheduled action. |
| Medium | Source inspection found that plain `btrim` treated tabs and line breaks around legacy email values as part of the dedupe key. | Fixed and verified. Normalization runs in both Contact selection branches. A cross-batch fixture includes tabs and line breaks. |
| Medium | PostgreSQL cannot store NUL or unpaired surrogates in a JSONB string. Input validation initially allowed those names. | Fixed. Both invalid values were rejected over HTTP in the final integration suite. |
| Low | The first two native demo attempts failed on different parallel reads while the portable PostgreSQL runtime also logged transient P1001 connection failures. | The clean demo passed with bounded database connection settings and sequential reads. The API emits safe Prisma codes and maps known connectivity failures to 503. |

The SQL review checked tenant predicates on both explicit and filtered selection, tenant-scoped reads and contact writes, parameterized identifiers supplied as values, and tuple-based keyset ordering on account/status/time/ID indexes. The worker review traced the durable preparation transaction, separate attempt and quota admission, locked commit of contacts and outcomes, repeat delivery no-op, and expiry-based redispatch. An isolated integration case exercises real Redis queue state loss after a crash. A separate outage test cuts active Redis TCP connections and restores them while the API retains the job in PostgreSQL.

Operational limits include PostgreSQL space and WAL during a large snapshot, one action row serializing counter updates, per-account quota lock contention, eventual delivery during infrastructure outages, and retention that requires an explicit policy. Authentication and authorization are deployment prerequisites. See [DECISIONS.md](DECISIONS.md), [VERIFICATION.md](VERIFICATION.md), and [BENCHMARK.md](BENCHMARK.md).
