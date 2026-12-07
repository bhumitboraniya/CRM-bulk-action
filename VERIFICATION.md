# Verification

| Command or check | Exit | Observed |
|---|---:|---|
| `node --version`, `npm.cmd --version`, `git --version` | 0 | Node v24.21.0, npm 11.19.0, Git 2.56.0.windows.4 |
| `docker version`, `wsl --list --verbose` | unavailable | Docker executable missing. WSL reported it is not installed. |
| `git status --short` | 128 | Starting directory has no Git metadata. |
| `pdftoppm -png -r 96 spec/assignment.pdf <temp-prefix>` | 0 | Three pages rendered and checked against the extracted specification. Poppler reported missing display fonts for Symbol and ArialUnicode. |
| `npm ci --prefer-offline --no-fund --no-audit` in clean copy | 0 (initial lockfile) | Installed 518 packages in the first clean copy. Repeating against the final patched lockfile. |
| `npm run db:generate` | 0 | Generated Prisma Client v6.19.3. |
| `npm run db:migrate` on initial portable databases | 0 | Applied `202612050001_initial` on isolated UTF-8 PostgreSQL 16.16 databases. |
| `npm run seed -- --count=100` | 0 | Seeded 100 synthetic contacts under the fixed demo account. |
| `npm run build`, `npm test` | 0 | TypeScript build and 3 Jest unit tests passed. Earlier build surfaced the ES2024 string library requirement, corrected in tsconfig. |
| `npm run test:integration` | 0 | 12 Jest integration cases passed against PostgreSQL 16.16 and Redis 7.4.9, using isolated queues and separate API/worker processes. |
| `docker-compose -f compose.yaml config --quiet` | 0 | Portable Docker Compose v2.39.4 validated the configuration. Docker engine execution is blocked on this Windows host. |
| `newman run postman/Shipmnts.postman_collection.json -e postman/Local.postman_environment.json --env-var baseUrl=http://127.0.0.1:53001 --delay-request 250 --bail --color off` | 0 | Newman 6.2.1 completed 22 total HTTP requests with 44 passing assertions and zero failures. One non-fatal Node deprecation warning came from Newman. |
| Oversized body reproduction | HTTP 500 | A body over 100 KiB initially mapped to 500. The clean integration suite verified the corrected 413. |
| `npm audit --omit=dev --json` on initial lockfile | 1 | Initial advisory packages were Zod and Prisma CLI/config dependencies. The final pinned versions and overrides addressed the high findings. |
| `npm audit --omit=dev` after updates | 0 | No production dependency vulnerabilities reported. Full `npm audit --json` exited 1 with 18 moderate development findings and zero high or critical findings. |
| `npm run db:migrate` on isolated benchmark database | 0 | Applied `202612050002_require_known_total`. Earlier attempts hit transient portable PostgreSQL connection errors. |
| `npm run lint` and `npm run typecheck` after dependency updates | 0 | Completed without lint or type errors before the optional SSE change. |
| `npm run benchmark -- --sizes=2000,10000 --workers=1,2 --samples=3` | 0 | All 12 standard-cap runs reconciled. The first benchmark launch timed out before returning measurements. Serial API/worker startup and a longer cold-start allowance resolved it. |
| `RATE_LIMIT=100000 npm run benchmark -- --sizes=100000 --workers=1,2 --samples=1` | 0 | Both higher-cap runs reconciled 100,000 contacts. Measured 65.035 s and 65.765 s end-to-end. See [BENCHMARK.md](BENCHMARK.md). |
| `git check-ignore -v spec/assignment.pdf spec/assignment.txt .env node_modules/ dist/ logs/example.log` | 0 | Temporary Git repository showed all listed paths excluded. A source manifest excluded private/generated paths and included the dependency lockfile. |

## Final clean-copy gate

The final source and lockfile ran from an isolated temporary directory using a fresh UTF-8 PostgreSQL database. A file hash check matched 26 project inputs in the working copy and release copy. The host and configuration were PostgreSQL 16.16, Redis 7.4.9, Node 24.21.0, npm 11.19.0, and a PostgreSQL pool of seven connections per process. The directly provisioned databases used local loopback, a 20 s connection timeout, and a 15 s pool timeout.

| Command or check | Exit | Observed |
|---|---:|---|
| `npm ci --prefer-offline --no-fund --no-audit` | 0 | Installed 518 packages using the final lockfile. npm reported dev-tool deprecation and install-script notices. |
| `npm run db:generate` | 0 | Generated Prisma Client 6.19.3. |
| `npm run db:migrate` | 0 | Applied both migrations to an empty database. |
| `npm run lint`, `npm run typecheck`, `npm run build` | 0 | All three successful. |
| `npm test` | 0 | 3/3 unit tests. |
| `npm run test:integration -- -t 'scoped progress'` | 0 | Targeted verification passed the progress stream test. |
| `npm run test:integration` | 0 | 15/15 integration tests in 61.612 s, including Redis TCP outage and recovery, crash replay, terminal preparation failure, validation regressions and SSE. |
| `npm run seed -- --count=100` | 0 | Seeded 100 contacts for the fixed synthetic account. |
| Artifact check | 0 | Validated 12 Markdown files for local links and balanced code fences. Parsed the updated Postman collection of 20 requests and the local environment. A targeted scan found no private key markers, test-runtime password, or personal contact patterns in delivery files. |
| `newman run postman/Shipmnts.postman_collection.json -e postman/Local.postman_environment.json --env-var baseUrl=http://127.0.0.1:59289 --delay-request 250 --bail --color off` | 0 | Newman 6.2.1 passed 40/40 assertions across 20 HTTP requests in 7 s. The ephemeral API port was assigned by the verification harness. |
| `node scripts/demo.js` with `API_URL=http://127.0.0.1:59289` | 0 | `demo: pass`. The action reported `COMPLETED_WITH_ERRORS`, 3 success, 1 expected `NOT_FOUND`, 0 skipped, 0 remaining, and 100% progress. |
| API and worker graceful exit | 0 | Harness sent graceful shutdown to both verified processes, observed the worker's stop event, and checked both child exit codes. |
| `npm run benchmark -- --sizes=2000 --workers=2 --samples=1` | 0 | Clean-copy smoke updated 2,000 contacts in 2,059 ms of database elapsed time. Workers split batches 2 + 2, zero failed or skipped, 58,281 entities/min projected, stats p95 11.55 ms. |

## Windows VS Code demo check on December 6, 2026

| Command or check | Exit | Observed |
|---|---:|---|
| `npm --version` and `npm.cmd --version` in PowerShell | 1, 0 | PowerShell blocked the unsigned `npm.ps1`. The CMD entry point returned 11.19.0 under the same execution policy. |
| `node "$env:LOCALAPPDATA\ShipmntsDemo\start-demo.cjs"` | 0 | The workstation-local launcher started dedicated loopback PostgreSQL and Redis and the API and worker. A second invocation found all four services ready. |
| `npm.cmd run db:migrate` and `npm.cmd run seed -- --count=100` | 0 | Applied both migrations to a fresh PostgreSQL instance and seeded 100 synthetic contacts. |
| `Invoke-RestMethod http://127.0.0.1:53001/health` and `npm.cmd run demo` | 0 | Health returned `status: ok`. The demo passed with 3 successes, 1 expected `NOT_FOUND`, 0 remaining, and 100% progress. |

## Optional dashboard follow-up on December 6, 2026

| Command or check | Exit | Observed |
|---|---:|---|
| `npm.cmd run build`, `npm.cmd run lint`, `npm.cmd run typecheck` | 0 | Built the opt-in API routes and passed lint and type checking. |
| `docker-compose -f compose.yaml config --quiet` | 0 | Compose configuration accepted the opt-in dashboard flag. |
| Live Chrome browser check through temporary Playwright Core 1.58.2 harness | 0 | Checked a synthetic QA account for contact selection, prefilled IDs, failed and skipped log filters, paging, scheduling, account switching, batch diagnostics, and tenant denial. Checked desktop and mobile renderings. |
| `npm.cmd test` and `npm.cmd run test:integration`, dashboard disabled | 0 | 3 unit and 15 integration tests passed after fresh migrations in an isolated PostgreSQL database. |
| `Invoke-WebRequest http://127.0.0.1:53001/dashboard/` and live browser smoke | 0 | Workstation dashboard returned HTTP 200. PostgreSQL and Redis reported reachable. Chrome rendered a completed demo action with measured processing time, processing rate, and its expected failed-item log. |
| Read back the candidate's 2,000-contact dashboard run through the action list and batch diagnostics | 0 | `COMPLETED`, 2,000 successful, 0 failed, 0 skipped, 0 remaining, and 4/4 batches finished. Durable timestamps show 1,322 ms from creation to completion, including 893 ms from snapshot to completion. |

## Hosted Docker verification on December 7, 2026

| Check | Exit | Observed |
|---|---:|---|
| Parse [the workflow](.github/workflows/ci.yml) with `js-yaml` and run `bash -n` on its command blocks | 0 | The backend and Compose jobs, push and manual triggers, and all 12 Bash command blocks passed local validation. |
| `docker-compose -f compose.yaml config --quiet` with the CI project name and dashboard settings | 0 | The configuration passed. The API, migration job, and worker share the image, and successful migrations gate API startup. |
| First hosted run | 1 | Backend regression passed. Compose built the image and applied migrations. Its first health probe hit a connection reset during API startup and exited 56. [First run](https://github.com/bhumitboraniya/CRM-bulk-action/actions/runs/47811092019) |
| Local readiness regression after the workflow fix | 0 | A test HTTP server dropped the first connection. The updated readiness probe retried and received a successful response on the second request. |
| Hosted backend regression and Docker Compose smoke on `dbc8f15` | PASS | Both jobs passed. Compose built and started the stack, applied migrations, checked health and the dashboard, seeded 100 synthetic contacts, and ran the end-to-end bulk-update demo. [Passing run](https://github.com/bhumitboraniya/CRM-bulk-action/actions/runs/47811910690) |
