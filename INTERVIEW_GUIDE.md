# Interview guide

### What does HTTP 202 establish?

The action and its initial work record committed in PostgreSQL. Dispatch and updates happen asynchronously. The client uses the `Location` header to follow the action. The account-scoped idempotency key and normalized request hash protect retried submissions.

### What happens if the dispatch process dies after claiming work?

Claiming for dispatch moves the batch's next publication time forward. The unfinished work is durable. Once the redispatch interval passes, a replica can publish the deterministic job ID again. If Redis already contains that job, BullMQ deduplicates the enqueue. Workers check PostgreSQL state before applying it.

### What happens if a worker dies before or after commit?

Before commit, PostgreSQL rolls back modifications from that transaction. Work can recover after its lease expires, subject to the attempt limit. After commit, the update, outcomes, counters and terminal batch state already agree. A redelivery sees the terminal state and returns without applying it again. BullMQ still offers at-least-once delivery.

### Can a query select an account's contacts and update its own filter field?

Yes. PostgreSQL materializes membership before any batch runs, so the original criteria determine the action's target set. Contact SQL also checks the account during each update. An explicit ID for an unavailable or foreign contact yields the same outcome.

### How are progress and errors calculated?

An unfinished snapshot has an unknown total. Once prepared, the action's three counters are incremented in the same transaction that records that batch's outcomes. An empty successful selection is complete at 100%. A failure during preparation is reported at the action level. Missing contacts and batch failures are visible in the item log.

### Why a PostgreSQL rate ledger?

It lets admission and the durable attempt claim commit together. A row lock serializes each account's admission independently, and the rolling sum counts weighted attempts across workers and actions. Admission remains conservative when a worker dies after reservation. The ledger persists through Redis loss. At higher load, measure contention from very small batches and clean expired history for cold accounts.

### Why use a stable winner for email deduplication?

Choosing the lowest UUID after normalizing the original emails makes the outcome independent of batch boundaries, worker order and the new email address. Dedupe applies only to the selected snapshot. Skipped contacts remain in the downstream audit.

### How do you extend the engine?

Register a new filter and selection adapter, or register an additional action handler on an existing entity. The handler receives the active transaction, the account and a bounded list of target IDs. The durable engine owns preparation, retries, logs and finalization. An action with nontransactional side effects would need its own durable outbox and downstream idempotency.

### Where does scaling eventually bottleneck?

Look at snapshot sort and write cost, per-account admission locking, per-action aggregate updates, contact lock contention and the total database connection pool across replicas. Independent accounts demonstrate available parallelism while retaining each tenant's quota. Measure against the intended workload before claiming a particular production volume.

### What would change before use with real CRM data?

Derive account scope from authenticated membership and enforce bulk-update permission. Apply operational retention and PII protection to stored patches, contact data and outcomes. Protect database and Redis access, use least-privilege credentials and monitor dispatch backlog, retries and lease age. The provided HTTP account header is intended for the local synthetic demo.
