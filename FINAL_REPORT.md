# Final report

The Shipmnts Bulk Action Platform passed the local release gates using a clean copy of the final lockfile and real PostgreSQL and Redis services. The release implements all mandatory application features, the three PDF optional features, and an SSE progress stream with polling fallback.

## Requirement status

| Requirement | Status | Evidence |
|---|---|---|
| Contact data, multi-field update and selection | PASS | PostgreSQL and Redis integration checked stored contact fields, bounded IDs and filters, zero selection, and missing/foreign targets. |
| Batches and horizontal processing | PASS | Rows are materialized before updates. Two real workers shared all multiworker benchmark runs with reconciled terminal counts. |
| Four official APIs, status, stats and entity logs | PASS | Live Jest integration and Newman checked list/create/detail/stats, filters, pagination, progress and per-entity outcomes. |
| Entity-agnostic extension | PASS | A synthetic adapter and action exercised the generic engine against PostgreSQL without engine changes. |
| Load testing | PASS | Twelve 2k/10k standard-cap runs and two 100k higher-cap runs reconciled. See [BENCHMARK.md](BENCHMARK.md). |
| Weighted rolling account limit | PASS | Integration exercised two workers, concurrent jobs on one account, a separate account, and retry admissions. |
| Whole-snapshot email deduplication | PASS | Integration checked cross-batch normalized email winners, skips, and updates to the selected original emails. |
| Persistent scheduling | PASS | Integration checked future and overdue work across worker restarts and offset normalization. |
| Reliability and isolation | PASS | Jest covered idempotency conflicts, tenant boundaries, bounded errors, crashes before and after commit, broker namespace loss and connectivity outage, and terminal preparation failure. |
| Final clean native setup and regression | PASS | Fresh install, two migrations, lint, typecheck, build, seed, 3 unit tests, and 15 integration tests all passed. |
| Final demo, Postman and graceful shutdown | PASS | Newman passed 40 assertions across 20 requests. Demo reconciled three successful updates and one expected missing ID. The API and worker exited gracefully. |
| Clean-copy throughput smoke | PASS | Two workers split four batches and reconciled 2,000 contacts in 2.059 s at the standard cap. |
| Local publication hygiene | PASS | Release source hashes matched, Markdown links resolved, and temporary Git ignore checks excluded the assignment and generated files. |
| Docker engine build and container startup | PASS on hosted Linux | The hosted job built the image, started the stack, applied migrations, checked the dashboard, and ran a verified bulk update. [Compose job](https://github.com/bhumitboraniya/CRM-bulk-action/actions/runs/47811910690/job/146604203107) |
| Hosted CI execution | PASS | The backend regression and Compose smoke jobs passed on commit `dbc8f15`. [GitHub Actions run](https://github.com/bhumitboraniya/CRM-bulk-action/actions/runs/47811910690) |
| GitHub publication | PASS | The assignment is published on [the repository's main branch](https://github.com/bhumitboraniya/CRM-bulk-action). |
| Loom recording and submission | Candidate-only | A recording script and submission checklist are in the repository. Follow [SUBMISSION_CHECKLIST.md](SUBMISSION_CHECKLIST.md). |

## Design and limitations

- PostgreSQL stores durable actions, targets, work leases and outcomes. Redis carries batch IDs. Delivery may repeat. Contact updates and terminal outcomes commit together.
- The per-account limiter uses a durable PostgreSQL ledger. This preserves the quota across Redis interruptions. Keep the same quota policy and queue namespace across replicas sharing a database.
- The demo header accepts a caller-provided account. Verified authentication, account membership and permission checks are prerequisites for exposure beyond a trusted demo network.
- The 100,000-contact benchmark used a higher test-only cap. The one-million-contact strategy is a design target. Review the measured scope and latency caveats in [BENCHMARK.md](BENCHMARK.md).
- Cancellation, linked retry, dry run and metrics were omitted from the stretch scope. The risk review and repairs are in [SELF_REVIEW.md](SELF_REVIEW.md).

Exact commands and exit results are in [VERIFICATION.md](VERIFICATION.md). The [README](README.md) contains setup and API usage, and [LOOM_SCRIPT.md](LOOM_SCRIPT.md) supplies the walkthrough. The candidate confirmed permitted AI use and can record using the verified Windows setup. The remaining recording, access, and email steps are in [SUBMISSION_CHECKLIST.md](SUBMISSION_CHECKLIST.md).
