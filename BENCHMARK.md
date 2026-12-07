# Benchmark evidence

The harness submits real filter-based HTTP updates, polls stats, and independently counts updated Contact rows and successful outcome rows in PostgreSQL. These runs used fresh synthetic accounts, one action per account, Node 24.21.0, PostgreSQL 16.16 and Redis 7.4.9 on Windows 11 build 26300. The host had an Intel i5-1145G7 with four physical cores, eight logical CPUs, and 31.4 GiB of RAM. API, workers and databases all ran locally.

## Reproduce

Set `DATABASE_URL` and `REDIS_URL` to dedicated services. The benchmark starts and stops its own API and worker processes and removes its synthetic data. The recorded PostgreSQL URL used local `sslmode=disable`, `connect_timeout=20`, `pool_timeout=15`, and `connection_limit=7` for this portable test runtime.

```sh
npm run db:migrate
npm run build
npm run benchmark -- --sizes=2000,10000 --workers=1,2 --samples=3
```

Defaults were 500 items per batch, four concurrent jobs per worker, a 500 ms dispatch poll, and 10,000 admitted attempts per account per rolling minute. Each account ran exactly one action within the production cap. The reported rate extrapolates the observed action time. Sustained traffic for one account remains capped at 10,000 per minute.

## Results at the standard cap

| Contacts | Worker processes | Samples | Median end-to-end | Median entities/min | End-to-end range | Stats p95 range |
|---:|---:|---:|---:|---:|---:|---:|
| 2,000 | 1 | 3 | 867 ms | 138,408 | 840–1,777 ms | 5.16–9.48 ms |
| 2,000 | 2 | 3 | 665 ms | 180,451 | 558–837 ms | 5.07–7.18 ms |
| 10,000 | 1 | 3 | 1,621 ms | 370,142 | 1,509–2,176 ms | 9.97–23.65 ms |
| 10,000 | 2 | 3 | 1,425 ms | 421,053 | 1,384–1,570 ms | 7.15–10.31 ms |

All 12 runs reconciled exactly with zero errors and zero skips. Both processes performed work in every two-worker run. Median projected throughput increased by 30% at 2,000 contacts and 14% at 10,000 contacts.

| Contacts | Workers | Run | Create ms | Observed ms | Prepare ms | Process ms | Entities/min | Stats p95 ms | In-flight / total polls | Batches per worker | Sampled worker RSS MiB |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|
| 2,000 | 1 | 1 | 738.20 | 2,512.20 | 59 | 1,368 | 67,530 | 9.48 | 51 / 51 | 4 | 106.3 |
| 2,000 | 1 | 2 | 17.95 | 870.09 | 56 | 558 | 142,857 | 6.07 | 26 / 40 | 4 | 110.2 |
| 2,000 | 1 | 3 | 10.80 | 876.49 | 47 | 561 | 138,408 | 5.16 | 26 / 40 | 4 | 113.2 |
| 10,000 | 1 | 1 | 11.88 | 2,203.43 | 357 | 1,330 | 275,735 | 12.90 | 62 / 62 | 20 | 122.0 |
| 10,000 | 1 | 2 | 21.86 | 1,538.36 | 434 | 904 | 397,614 | 23.65 | 39 / 40 | 20 | 122.0 |
| 10,000 | 1 | 3 | 19.33 | 1,645.18 | 284 | 858 | 370,142 | 9.97 | 48 / 48 | 20 | 122.0 |
| 2,000 | 2 | 1 | 297.49 | 1,085.46 | 84 | 433 | 143,369 | 7.18 | 24 / 40 | 2 + 2 | 105.4 + 104.7 |
| 2,000 | 2 | 2 | 11.88 | 699.61 | 70 | 290 | 180,451 | 5.07 | 21 / 40 | 2 + 2 | 106.0 + 105.3 |
| 2,000 | 2 | 3 | 14.78 | 582.22 | 69 | 404 | 215,054 | 5.74 | 18 / 40 | 2 + 2 | 106.9 + 107.1 |
| 10,000 | 2 | 1 | 9.54 | 1,436.83 | 253 | 1,117 | 421,053 | 7.15 | 42 / 42 | 10 + 10 | 114.4 + 114.1 |
| 10,000 | 2 | 2 | 13.88 | 1,416.90 | 471 | 485 | 433,526 | 10.31 | 40 / 40 | 8 + 12 | 119.3 + 120.6 |
| 10,000 | 2 | 3 | 16.24 | 1,583.97 | 332 | 800 | 382,166 | 8.14 | 47 / 47 | 11 + 9 | 119.3 + 122.3 |

End-to-end is the interval from durable creation to durable completion. Observed time includes the HTTP create and the next successful terminal poll. Prepare starts at the first preparation claim. Process includes the dispatch wait after snapshot commit. The harness pads fast samples to 40 stats requests using post-terminal reads, so their p95 includes settled reads. RSS is the running maximum of samples taken at preparation or batch commit in each process. It excludes API, database, and broker memory.

The first POST in each worker group includes initial client and database connection costs. Preparation and dispatch occupy a larger share of small runs, while concurrent weights and counters still serialize briefly per account or action. The timing combines CPU, database I/O, and contention. A one-million-contact workload and sustained multi-tenant traffic remain unmeasured.

## 100,000-contact comparison with a higher cap

```powershell
$env:RATE_LIMIT = '100000'
npm run benchmark -- --sizes=100000 --workers=1,2 --samples=1
Remove-Item Env:RATE_LIMIT
```

| Workers | Create ms | End-to-end ms | Observed ms | Prepare ms | Process ms | Entities/min | Stats p95 ms | Polls | Batches per worker | Sampled worker RSS MiB |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|
| 1 | 229.88 | 65,035 | 65,258.74 | 3,468 | 61,180 | 92,258 | 8.71 | 1,884 | 200 | 156.4 |
| 2 | 244.16 | 65,765 | 65,985.16 | 3,986 | 61,548 | 91,234 | 24.78 | 1,688 | 87 + 113 | 125.9 + 142.8 |

Both runs updated and reconciled all 100,000 contacts, with zero errors and zero skips. The 100,000 cap was enforced independently of Redis. Each action used the entire nominal window. An admitted retry can force some work into the next window at this configuration. Admission deferral sampling was outside this benchmark, so the roughly 61-second processing phases have no measured breakdown by quota wait, retry, or database contention. Two workers shared work and took slightly longer in this single sample.
