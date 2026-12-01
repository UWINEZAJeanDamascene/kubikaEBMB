ALTER TABLE pharmacy_patients
  ADD COLUMN allergies JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN current_medications JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN allergy_history_status VARCHAR(24) NOT NULL DEFAULT 'UNKNOWN',
  ADD COLUMN medication_history_status VARCHAR(24) NOT NULL DEFAULT 'UNKNOWN';

ALTER TABLE pharmacy_patients
  ADD CONSTRAINT pharmacy_patients_allergy_history_status_check
    CHECK (allergy_history_status IN ('UNKNOWN', 'NONE_KNOWN', 'RECORDED')),
  ADD CONSTRAINT pharmacy_patients_medication_history_status_check
    CHECK (medication_history_status IN ('UNKNOWN', 'NONE_REPORTED', 'RECORDED'));

ALTER TABLE pharmacy_prescription_lines
  ADD COLUMN active_ingredients JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE pharmacy_prescription_fills
  ADD COLUMN safety_check_hash CHAR(64),
  ADD COLUMN safety_acknowledged_at TIMESTAMPTZ(3),
  ADD COLUMN safety_acknowledged_by_id CHAR(24),
  ADD COLUMN safety_acknowledgement VARCHAR(500);

CREATE TABLE pharmacy_drug_interaction_rules (
  id CHAR(24) PRIMARY KEY,
  company_id CHAR(24) NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  ingredient_a VARCHAR(160) NOT NULL,
  ingredient_a_key VARCHAR(180) NOT NULL,
  ingredient_b VARCHAR(160) NOT NULL,
  ingredient_b_key VARCHAR(180) NOT NULL,
  severity VARCHAR(24) NOT NULL,
  description VARCHAR(500) NOT NULL,
  recommended_action VARCHAR(500) NOT NULL,
  source_reference VARCHAR(500) NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by_id CHAR(24) NOT NULL,
  updated_by_id CHAR(24),
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT pharmacy_drug_interaction_rules_distinct_ingredients_check
    CHECK (ingredient_a_key <> ingredient_b_key),
  CONSTRAINT pharmacy_drug_interaction_rules_severity_check
    CHECK (severity IN ('INFO', 'MODERATE', 'HIGH', 'CONTRAINDICATED'))
);

CREATE UNIQUE INDEX pharmacy_drug_interaction_rules_company_pair_key
  ON pharmacy_drug_interaction_rules(company_id, ingredient_a_key, ingredient_b_key);
CREATE INDEX pharmacy_drug_interaction_rules_company_active_severity_idx
  ON pharmacy_drug_interaction_rules(company_id, is_active, severity);
