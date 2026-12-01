ALTER TABLE pharmacy_insurance_providers
  ADD COLUMN enforce_formulary BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE pharmacy_insurance_eligibilities
  ADD COLUMN formulary_snapshot JSONB;

ALTER TABLE stock_batches
  ADD COLUMN pharmacy_price_ceiling DECIMAL(19,4);

ALTER TABLE stock_batches
  ADD CONSTRAINT stock_batches_pharmacy_price_ceiling_check
  CHECK (pharmacy_price_ceiling IS NULL OR pharmacy_price_ceiling >= 0);

CREATE TABLE pharmacy_insurance_formulary_items (
  id CHAR(24) PRIMARY KEY,
  company_id CHAR(24) NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  provider_id CHAR(24) NOT NULL REFERENCES pharmacy_insurance_providers(id) ON DELETE CASCADE,
  product_id CHAR(24) NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  is_covered BOOLEAN NOT NULL DEFAULT TRUE,
  reimbursable_unit_price DECIMAL(19,4) NOT NULL,
  requires_authorization BOOLEAN NOT NULL DEFAULT FALSE,
  max_quantity_per_claim DECIMAL(19,4),
  effective_from DATE,
  effective_to DATE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by_id CHAR(24) NOT NULL,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT pharmacy_insurance_formulary_provider_product_key UNIQUE (provider_id, product_id),
  CONSTRAINT pharmacy_insurance_formulary_reimbursable_price_check CHECK (reimbursable_unit_price >= 0),
  CONSTRAINT pharmacy_insurance_formulary_max_quantity_check CHECK (max_quantity_per_claim IS NULL OR max_quantity_per_claim > 0),
  CONSTRAINT pharmacy_insurance_formulary_effective_range_check CHECK (effective_to IS NULL OR effective_from IS NULL OR effective_to >= effective_from)
);

CREATE INDEX pharmacy_insurance_formulary_company_provider_active_idx
  ON pharmacy_insurance_formulary_items(company_id, provider_id, is_active);
CREATE INDEX pharmacy_insurance_formulary_company_product_active_idx
  ON pharmacy_insurance_formulary_items(company_id, product_id, is_active);
