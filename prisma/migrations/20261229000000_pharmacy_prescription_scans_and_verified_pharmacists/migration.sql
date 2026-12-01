CREATE TABLE "pharmacy_registered_pharmacists" (
    "id" CHAR(24) NOT NULL,
    "company_id" CHAR(24) NOT NULL,
    "user_id" CHAR(24) NOT NULL,
    "registration_number" VARCHAR(80) NOT NULL,
    "license_expires_at" DATE NOT NULL,
    "verified_at" TIMESTAMPTZ(3),
    "verified_by_id" CHAR(24),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "pharmacy_registered_pharmacists_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "pharmacy_registered_pharmacists_company_id_user_id_key"
    ON "pharmacy_registered_pharmacists"("company_id", "user_id");
CREATE UNIQUE INDEX "pharmacy_registered_pharmacists_company_id_registration_number_key"
    ON "pharmacy_registered_pharmacists"("company_id", "registration_number");
CREATE INDEX "pharmacy_registered_pharmacists_company_id_verified_at_license_expires_at_idx"
    ON "pharmacy_registered_pharmacists"("company_id", "verified_at", "license_expires_at");

ALTER TABLE "pharmacy_registered_pharmacists"
    ADD CONSTRAINT "pharmacy_registered_pharmacists_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "pharmacy_registered_pharmacists"
    ADD CONSTRAINT "pharmacy_registered_pharmacists_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "pharmacy_registered_pharmacists"
    ADD CONSTRAINT "pharmacy_registered_pharmacists_verified_by_id_fkey"
    FOREIGN KEY ("verified_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "pharmacy_prescription_scans" (
    "prescription_id" CHAR(24) NOT NULL,
    "company_id" CHAR(24) NOT NULL,
    "register_id" CHAR(24) NOT NULL,
    "file_name" VARCHAR(180) NOT NULL,
    "mime_type" VARCHAR(80) NOT NULL,
    "file_size" INTEGER NOT NULL,
    "sha256" CHAR(64) NOT NULL,
    "content" BYTEA NOT NULL,
    "uploaded_by_id" CHAR(24) NOT NULL,
    "uploaded_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "pharmacy_prescription_scans_pkey" PRIMARY KEY ("prescription_id")
);

CREATE UNIQUE INDEX "pharmacy_prescriptions_company_id_register_id_id_key"
    ON "pharmacy_prescriptions"("company_id", "register_id", "id");
CREATE UNIQUE INDEX "pharmacy_prescription_scans_company_id_register_id_prescription_id_key"
    ON "pharmacy_prescription_scans"("company_id", "register_id", "prescription_id");

CREATE INDEX "pharmacy_prescription_scans_company_id_register_id_uploaded_at_idx"
    ON "pharmacy_prescription_scans"("company_id", "register_id", "uploaded_at" DESC);

ALTER TABLE "pharmacy_prescription_scans"
    ADD CONSTRAINT "pharmacy_prescription_scans_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "pharmacy_prescription_scans"
    ADD CONSTRAINT "pharmacy_prescription_scans_company_id_register_id_prescription_id_fkey"
    FOREIGN KEY ("company_id", "register_id", "prescription_id")
    REFERENCES "pharmacy_prescriptions"("company_id", "register_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "pharmacy_prescription_scans"
    ADD CONSTRAINT "pharmacy_prescription_scans_uploaded_by_id_fkey"
    FOREIGN KEY ("uploaded_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
