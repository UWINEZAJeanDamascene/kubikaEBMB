ALTER TABLE "restaurant_orders"
  ADD COLUMN "customer_name" VARCHAR(120),
  ADD COLUMN "customer_phone" VARCHAR(32),
  ADD COLUMN "delivery_address" TEXT;

CREATE TABLE "restaurant_reservations" (
  "id" CHAR(24) NOT NULL,
  "company_id" CHAR(24) NOT NULL,
  "table_id" CHAR(24) NOT NULL,
  "guest_name" VARCHAR(120) NOT NULL,
  "guest_phone" VARCHAR(32) NOT NULL,
  "guest_count" INTEGER NOT NULL,
  "starts_at" TIMESTAMPTZ(3) NOT NULL,
  "ends_at" TIMESTAMPTZ(3) NOT NULL,
  "status" VARCHAR(16) NOT NULL DEFAULT 'reserved',
  "seated_order_id" CHAR(24),
  "created_by_id" CHAR(24) NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "restaurant_reservations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "restaurant_reservations_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "restaurant_reservations_company_id_table_id_fkey"
    FOREIGN KEY ("company_id", "table_id")
    REFERENCES "restaurant_tables"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "restaurant_reservations_company_id_id_key"
  ON "restaurant_reservations"("company_id", "id");
CREATE INDEX "restaurant_reservations_company_table_status_start_idx"
  ON "restaurant_reservations"("company_id", "table_id", "status", "starts_at");
CREATE INDEX "restaurant_reservations_company_status_end_idx"
  ON "restaurant_reservations"("company_id", "status", "ends_at");
