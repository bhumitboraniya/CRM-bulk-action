-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateTable
CREATE TABLE "accounts" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "contacts" (
    "id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "email" VARCHAR(254),
    "age" INTEGER NOT NULL,
    "status" VARCHAR(12) NOT NULL,

    CONSTRAINT "contacts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bulk_actions" (
    "id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "entity" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "selection" JSONB NOT NULL,
    "changes" JSONB NOT NULL,
    "deduplicate_by_email" BOOLEAN NOT NULL,
    "idempotency_key" VARCHAR(128),
    "request_hash" CHAR(64) NOT NULL,
    "status" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "scheduled_at" TIMESTAMPTZ(3),
    "started_at" TIMESTAMPTZ(3),
    "prepared_at" TIMESTAMPTZ(3),
    "finished_at" TIMESTAMPTZ(3),
    "total" INTEGER,
    "success" INTEGER NOT NULL DEFAULT 0,
    "failed" INTEGER NOT NULL DEFAULT 0,
    "skipped" INTEGER NOT NULL DEFAULT 0,
    "error_code" TEXT,

    CONSTRAINT "bulk_actions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bulk_action_batches" (
    "id" BIGSERIAL NOT NULL,
    "action_id" UUID NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "size" INTEGER NOT NULL,
    "available_at" TIMESTAMPTZ(3) NOT NULL,
    "next_dispatch_at" TIMESTAMPTZ(3) NOT NULL,
    "lease_until" TIMESTAMPTZ(3),
    "claim_token" UUID,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "finished_at" TIMESTAMPTZ(3),

    CONSTRAINT "bulk_action_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bulk_action_items" (
    "action_id" UUID NOT NULL,
    "entity_id" UUID NOT NULL,
    "batch_ordinal" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "skip_reason" TEXT,
    "error_code" TEXT,
    "processed_at" TIMESTAMPTZ(3),

    CONSTRAINT "bulk_action_items_pkey" PRIMARY KEY ("action_id","entity_id")
);

-- CreateTable
CREATE TABLE "rate_reservations" (
    "id" BIGSERIAL NOT NULL,
    "account_id" UUID NOT NULL,
    "admitted_at" TIMESTAMPTZ(6) NOT NULL,
    "weight" INTEGER NOT NULL,

    CONSTRAINT "rate_reservations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "contacts_account_id_id_idx" ON "contacts"("account_id", "id");

-- CreateIndex
CREATE INDEX "contacts_account_id_status_id_idx" ON "contacts"("account_id", "status", "id");

-- CreateIndex
CREATE INDEX "bulk_actions_account_id_created_at_id_idx" ON "bulk_actions"("account_id", "created_at" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "bulk_actions_account_id_status_created_at_id_idx" ON "bulk_actions"("account_id", "status", "created_at" DESC, "id" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "bulk_actions_account_id_idempotency_key_key" ON "bulk_actions"("account_id", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "bulk_action_batches_action_id_ordinal_key" ON "bulk_action_batches"("action_id", "ordinal");

-- CreateIndex
CREATE INDEX "bulk_action_items_action_id_status_entity_id_idx" ON "bulk_action_items"("action_id", "status", "entity_id");

-- CreateIndex
CREATE INDEX "bulk_action_items_action_id_batch_ordinal_idx" ON "bulk_action_items"("action_id", "batch_ordinal");

-- CreateIndex
CREATE INDEX "rate_reservations_account_id_admitted_at_idx" ON "rate_reservations"("account_id", "admitted_at");

-- AddForeignKey
ALTER TABLE "contacts" ADD CONSTRAINT "contacts_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bulk_actions" ADD CONSTRAINT "bulk_actions_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bulk_action_batches" ADD CONSTRAINT "bulk_action_batches_action_id_fkey" FOREIGN KEY ("action_id") REFERENCES "bulk_actions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bulk_action_items" ADD CONSTRAINT "bulk_action_items_action_id_fkey" FOREIGN KEY ("action_id") REFERENCES "bulk_actions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rate_reservations" ADD CONSTRAINT "rate_reservations_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Constraints and dispatch index outside the Prisma schema language.
ALTER TABLE contacts ADD CONSTRAINT contacts_fields_check
  CHECK (age BETWEEN 0 AND 130 AND status IN ('ACTIVE', 'INACTIVE', 'ARCHIVED'));
ALTER TABLE bulk_actions ADD CONSTRAINT bulk_actions_status_check
  CHECK (status IN ('SCHEDULED', 'QUEUED', 'PREPARING', 'PROCESSING', 'COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED'));
ALTER TABLE bulk_actions ADD CONSTRAINT bulk_actions_counts_check
  CHECK (success >= 0 AND failed >= 0 AND skipped >= 0 AND
    (total IS NULL AND success + failed + skipped = 0 OR total >= success + failed + skipped));
ALTER TABLE bulk_action_batches ADD CONSTRAINT bulk_action_batches_bounds_check
  CHECK (attempts >= 0 AND (ordinal = 0 AND size = 0 OR ordinal > 0 AND size BETWEEN 1 AND 2000));
ALTER TABLE bulk_action_items ADD CONSTRAINT bulk_action_items_status_check
  CHECK (batch_ordinal > 0 AND status IN ('PENDING', 'SUCCESS', 'FAILED', 'SKIPPED'));
ALTER TABLE rate_reservations ADD CONSTRAINT rate_reservations_weight_check CHECK (weight > 0);
CREATE INDEX bulk_action_batches_dispatch_idx ON bulk_action_batches(next_dispatch_at, id)
  WHERE finished_at IS NULL;
