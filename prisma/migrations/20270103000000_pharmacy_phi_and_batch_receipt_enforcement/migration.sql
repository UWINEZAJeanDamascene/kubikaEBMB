-- Patient identity values are stored as authenticated application ciphertext.
-- Backfill is performed by scripts/encryptPharmacyPatientIdentities.js before
-- the API accepts traffic. NOT VALID keeps legacy rows deployable in order to
-- let that one-time migration run, while rejecting new plaintext writes.
-- The legacy date-of-birth check assumes a native DATE column and cannot be
-- retained once that field contains authenticated ciphertext.
ALTER TABLE "pharmacy_patients" DROP CONSTRAINT IF EXISTS "pharmacy_patients_birth_date_check";

ALTER TABLE "pharmacy_patients"
  ALTER COLUMN "full_name" TYPE TEXT,
  ALTER COLUMN "phone" TYPE TEXT,
  ALTER COLUMN "date_of_birth" TYPE TEXT USING CASE
    WHEN "date_of_birth" IS NULL THEN NULL
    ELSE to_char("date_of_birth", 'YYYY-MM-DD')
  END;

DROP INDEX IF EXISTS "pharmacy_patients_company_id_register_id_full_name_idx";
DROP INDEX IF EXISTS "pharmacy_patients_company_id_register_id_phone_idx";

ALTER TABLE "pharmacy_patients"
  ADD COLUMN "full_name_lookup" CHAR(64) NOT NULL DEFAULT repeat('0', 64),
  ADD COLUMN "full_name_search_tokens" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "phone_lookup" CHAR(64),
  ADD COLUMN "phone_search_tokens" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

CREATE INDEX "pharmacy_patients_company_id_register_id_full_name_lookup_idx"
  ON "pharmacy_patients"("company_id", "register_id", "full_name_lookup");
CREATE INDEX "pharmacy_patients_company_id_register_id_phone_lookup_idx"
  ON "pharmacy_patients"("company_id", "register_id", "phone_lookup");
CREATE INDEX "pharmacy_patients_full_name_search_tokens_gin_idx"
  ON "pharmacy_patients" USING GIN ("full_name_search_tokens");
CREATE INDEX "pharmacy_patients_phone_search_tokens_gin_idx"
  ON "pharmacy_patients" USING GIN ("phone_search_tokens");

ALTER TABLE "pharmacy_patients"
  ADD CONSTRAINT "pharmacy_patients_identity_ciphertext_check" CHECK (
    left("full_name", length('pharmacy-phi:v1:')) = 'pharmacy-phi:v1:'
    AND ("phone" IS NULL OR left("phone", length('pharmacy-phi:v1:')) = 'pharmacy-phi:v1:')
    AND ("date_of_birth" IS NULL OR left("date_of_birth", length('pharmacy-phi:v1:')) = 'pharmacy-phi:v1:')
  ) NOT VALID;

ALTER TABLE "stock_audit_lines"
  ADD COLUMN "batch_number" TEXT,
  ADD COLUMN "lot_number" TEXT,
  ADD COLUMN "expiry_date" TIMESTAMPTZ(3);
