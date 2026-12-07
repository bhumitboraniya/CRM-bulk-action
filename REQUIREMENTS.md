# Requirement matrix

| ID | Requirement | Implementation | Verification |
|---|---|---|---|
| R01 | Contact data and multi-field update | [Contact adapter and action](src/contact.ts) | PASS. Integration updates fields and checks database values, explicit IDs, filters, zero targets, and invalid inputs. |
| R02 | Bounded batch processing | [Snapshot and execution](src/work.ts) | PASS. Integration reconciles item limits and terminal results. 200 batches completed in each 100k sample. |
| R03 | Horizontal scaling | [Independent workers](src/worker.ts) | PASS. Integration and benchmark confirmed work across two distinct processes. |
| R04 | Entity logs and filters | [Scoped log queries](src/action-service.ts) | PASS. Integration checks sorted status-filtered pages and per-item codes for absent, foreign and duplicate targets. |
| R05 | Four official endpoints | [Bulk action controller](src/api.ts) | PASS. Jest checks paths, status codes, action detail, pagination and replay. |
| R06 | Status, stats and progress | [Transactional lifecycle](src/work.ts) and [API](src/api.ts) | PASS. Integration checks counters, reconciliation, zero/unknown totals, terminal states and scoped SSE. |
| R07 | Entity-agnostic engine | [Entity and action registries](src/registry.ts) | PASS. Synthetic registration exercises the create path, then materialization and application on PostgreSQL. |
| R08 | Thousands-per-minute load test | [Benchmark harness](scripts/benchmark.js) | PASS. [Measured 2k, 10k and 100k runs](BENCHMARK.md) exceeded the assignment's load-test target. |
| O01 | Weighted per-account rolling limit | [Durable database reservations](src/work.ts) | PASS. Integration checks multiple actions and workers, independent tenants, expiry, and weighted retries. |
| O02 | Email deduplication | [Normalizing selector](src/contact.ts) and [global ranking](src/work.ts) | PASS. Locally tested across batch boundaries, with case/whitespace variation and original emails changed by the update. |
| O03 | Persistent future scheduling | [UTC validation](src/action-service.ts) and [DB due-time gate](src/work.ts) | PASS. Integration tests future and overdue execution, offset normalization, restart and rejection of invalid times. |
| E01 | Recovery and isolation | [Leased outbox](src/work.ts), [worker dispatcher](src/worker.ts), [scoped API](src/api.ts) | PASS. Integration verifies crash rollback, commit-before-ACK replay, lost queue state, live Redis connectivity outage, bounded errors, and terminal preparation failure. |
| D01 | Postman, README and diagrams | [Postman files](postman/Shipmnts.postman_collection.json), [README](README.md) | PASS. Final Newman run executed 20 requests and passed all 40 assertions. README setup, diagrams and demo agree with the tested routes. |
| D02 | Loom, GitHub and reviewer access | [Recording script](LOOM_SCRIPT.md) and [submission checklist](SUBMISSION_CHECKLIST.md) | Candidate-only. Local artifacts prepared. |

Fixture-level test names and assertions are in [the integration suite](test/integration.test.js) and [unit suite](test/unit.test.js). See [VERIFICATION.md](VERIFICATION.md) for commands and results.
