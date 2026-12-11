CREATE TABLE "pos_supermarket_favorites" (
  "id" CHAR(24) NOT NULL,
  "company_id" CHAR(24) NOT NULL,
  "warehouse_id" CHAR(24),
  "owner_type" VARCHAR(16) NOT NULL,
  "owner_id" CHAR(24) NOT NULL,
  "product_id" CHAR(24) NOT NULL,
  "created_by_id" CHAR(24),
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "pos_supermarket_favorites_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "pos_supermarket_favorites_owner_type_check"
    CHECK ("owner_type" IN ('STORE', 'CASHIER')),
  CONSTRAINT "pos_supermarket_favorites_owner_scope_check"
    CHECK (
      ("owner_type" = 'STORE' AND "warehouse_id" IS NOT NULL AND "owner_id" = "warehouse_id")
      OR ("owner_type" = 'CASHIER' AND "warehouse_id" IS NULL)
    ),
  CONSTRAINT "pos_supermarket_favorites_company_fk"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "pos_supermarket_favorites_warehouse_fk"
    FOREIGN KEY ("warehouse_id") REFERENCES "warehouses"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "pos_supermarket_favorites_product_fk"
    FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE NO ACTION
);

CREATE UNIQUE INDEX "pos_supermarket_favorites_scope_product_key"
  ON "pos_supermarket_favorites"("company_id", "owner_type", "owner_id", "product_id");
CREATE INDEX "pos_supermarket_favorites_scope_idx"
  ON "pos_supermarket_favorites"("company_id", "owner_type", "owner_id");
