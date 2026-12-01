CREATE TABLE "pharmacy_branch_profiles" (
  "id" CHAR(24) NOT NULL,
  "company_id" CHAR(24) NOT NULL,
  "branch_id" CHAR(24) NOT NULL,
  "pharmacy_license_number" VARCHAR(80) NOT NULL DEFAULT '',
  "license_issuer" VARCHAR(120) NOT NULL DEFAULT '',
  "license_expiry" DATE,
  "premises_permit" VARCHAR(120) NOT NULL DEFAULT '',
  "responsible_pharmacist_name" VARCHAR(120) NOT NULL DEFAULT '',
  "responsible_pharmacist_id" CHAR(24),
  "controlled_medicine_authorized" BOOLEAN NOT NULL DEFAULT false,
  "insurer_provider_ids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "price_list_id" CHAR(24),
  "review_status" VARCHAR(16) NOT NULL DEFAULT 'draft',
  "updated_by_id" CHAR(24),
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "pharmacy_branch_profiles_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "pharmacy_branch_profiles_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "pharmacy_branch_profiles_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "warehouses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "pharmacy_branch_profiles_price_list_id_fkey" FOREIGN KEY ("price_list_id") REFERENCES "price_lists"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "pharmacy_branch_profiles_review_status_check" CHECK ("review_status" IN ('draft', 'prepared', 'approved'))
);

CREATE UNIQUE INDEX "pharmacy_branch_profiles_company_id_branch_id_key" ON "pharmacy_branch_profiles"("company_id", "branch_id");
CREATE UNIQUE INDEX "pharmacy_branch_profiles_branch_id_key" ON "pharmacy_branch_profiles"("branch_id");
CREATE INDEX "pharmacy_branch_profiles_company_id_review_status_idx" ON "pharmacy_branch_profiles"("company_id", "review_status");
CREATE INDEX "pharmacy_branch_profiles_company_id_price_list_id_idx" ON "pharmacy_branch_profiles"("company_id", "price_list_id");
