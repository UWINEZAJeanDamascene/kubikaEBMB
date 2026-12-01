ALTER TABLE stock_batches
  ADD COLUMN quarantine_reason VARCHAR(40);

ALTER TABLE stock_batches
  ADD CONSTRAINT stock_batches_quarantine_reason_check
  CHECK (quarantine_reason IS NULL OR quarantine_reason IN ('manual', 'recall', 'temperature_excursion'));

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conname = 'warehouses_company_id_id_key'
       AND conrelid = 'warehouses'::regclass
  ) THEN
    ALTER TABLE warehouses
      ADD CONSTRAINT warehouses_company_id_id_key UNIQUE (company_id, id);
  END IF;
END $$;

ALTER TABLE stock_batches
  ADD CONSTRAINT stock_batches_company_product_id_key UNIQUE (company_id, product_id, id);

ALTER TABLE invoice_lines
  ADD CONSTRAINT invoice_lines_company_product_id_key UNIQUE (company_id, product_id, id);

CREATE TABLE invoice_line_batch_allocations (
  id CHAR(24) PRIMARY KEY,
  company_id CHAR(24) NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  invoice_id CHAR(24) NOT NULL,
  invoice_line_id CHAR(24) NOT NULL,
  product_id CHAR(24) NOT NULL,
  stock_batch_id CHAR(24) NOT NULL,
  warehouse_id CHAR(24) NOT NULL,
  batch_no_snapshot VARCHAR(120) NOT NULL,
  expiry_date_snapshot TIMESTAMPTZ(3),
  quantity DECIMAL(19,4) NOT NULL,
  unit_cost_snapshot DECIMAL(19,6) NOT NULL,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT invoice_line_batch_allocations_positive_quantity_check CHECK (quantity > 0),
  CONSTRAINT invoice_line_batch_allocations_invoice_fk
    FOREIGN KEY (company_id, invoice_id) REFERENCES invoices(company_id, id) ON DELETE CASCADE,
  CONSTRAINT invoice_line_batch_allocations_invoice_line_fk
    FOREIGN KEY (company_id, product_id, invoice_line_id)
    REFERENCES invoice_lines(company_id, product_id, id) ON DELETE CASCADE,
  CONSTRAINT invoice_line_batch_allocations_stock_batch_fk
    FOREIGN KEY (company_id, product_id, stock_batch_id)
    REFERENCES stock_batches(company_id, product_id, id) ON DELETE RESTRICT,
  CONSTRAINT invoice_line_batch_allocations_invoice_line_batch_key UNIQUE (invoice_line_id, stock_batch_id)
);
CREATE INDEX invoice_line_batch_allocations_company_batch_history_idx
  ON invoice_line_batch_allocations(company_id, stock_batch_id, created_at DESC);
CREATE INDEX invoice_line_batch_allocations_company_invoice_idx
  ON invoice_line_batch_allocations(company_id, invoice_id);

-- Backfill only sales whose text movement contains an unambiguous invoice line
-- and whose lot identities resolve to a retained stock_batches row.
WITH candidate_sales AS (
  SELECT sm.id AS movement_id,
         sm.company_id,
         sm.product_id,
         sm.warehouse_id,
         sm.reference_document_id AS invoice_id,
         sm.batch_number,
         COUNT(*) OVER (
           PARTITION BY sm.company_id, sm.reference_document_id, sm.product_id, sm.warehouse_id
         ) AS movement_count
    FROM stock_movements sm
    JOIN invoices i
      ON i.id = sm.reference_document_id
     AND i.company_id = sm.company_id
   WHERE sm.reference_model = 'Invoice'
     AND sm.reference_type = 'invoice'
     AND sm.batch_number IS NOT NULL
     AND btrim(sm.batch_number) <> ''
), uniquely_matched_sales AS (
  SELECT cs.*, il.id AS invoice_line_id,
         COUNT(il.id) OVER (PARTITION BY cs.movement_id) AS invoice_line_match_count
    FROM candidate_sales cs
    JOIN invoice_lines il
      ON il.company_id = cs.company_id
     AND il.invoice_id = cs.invoice_id
     AND il.product_id = cs.product_id
     AND (il.warehouse_id = cs.warehouse_id OR il.warehouse_id IS NULL)
   WHERE cs.movement_count = 1
), allocation_tokens AS (
  SELECT ums.*, token.token_text, token.token_index,
         regexp_match(token.token_text, '^(.*):([0-9]+([.][0-9]+)?)$') AS parsed
    FROM uniquely_matched_sales ums
    CROSS JOIN LATERAL regexp_split_to_table(ums.batch_number, ',[[:space:]]*')
      WITH ORDINALITY AS token(token_text, token_index)
   WHERE ums.invoice_line_match_count = 1
), resolved_allocations AS (
  SELECT at.movement_id, at.company_id, at.invoice_id, at.invoice_line_id,
         at.product_id, sb.id AS stock_batch_id, sb.warehouse_id,
         sb.batch_no AS batch_no_snapshot, sb.expiry_date AS expiry_date_snapshot,
         at.parsed[2]::DECIMAL(19,4) AS quantity,
         sb.unit_cost AS unit_cost_snapshot, at.token_index
    FROM allocation_tokens at
    JOIN stock_batches sb
      ON sb.company_id = at.company_id
     AND sb.product_id = at.product_id
     AND sb.warehouse_id = at.warehouse_id
     AND upper(sb.batch_no) = upper(at.parsed[1])
   WHERE at.parsed IS NOT NULL
     AND at.parsed[2]::DECIMAL(19,4) > 0
)
INSERT INTO invoice_line_batch_allocations (
  id, company_id, invoice_id, invoice_line_id, product_id, stock_batch_id,
  warehouse_id, batch_no_snapshot, expiry_date_snapshot, quantity,
  unit_cost_snapshot, created_at
)
SELECT substr(md5(ra.movement_id || ':' || ra.token_index::text), 1, 24),
       ra.company_id, ra.invoice_id, ra.invoice_line_id, ra.product_id,
       ra.stock_batch_id, ra.warehouse_id, ra.batch_no_snapshot,
       ra.expiry_date_snapshot, ra.quantity, ra.unit_cost_snapshot, CURRENT_TIMESTAMP
  FROM resolved_allocations ra
ON CONFLICT (invoice_line_id, stock_batch_id) DO NOTHING;

CREATE TABLE pharmacy_cold_storage_units (
  id CHAR(24) PRIMARY KEY,
  company_id CHAR(24) NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  warehouse_id CHAR(24) NOT NULL,
  code VARCHAR(40) NOT NULL,
  name VARCHAR(120) NOT NULL,
  minimum_temperature_c DECIMAL(5,2) NOT NULL,
  maximum_temperature_c DECIMAL(5,2) NOT NULL,
  maximum_log_interval_minutes INTEGER NOT NULL DEFAULT 60,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  status VARCHAR(24) NOT NULL DEFAULT 'awaiting_reading',
  last_temperature_c DECIMAL(5,2),
  last_logged_at TIMESTAMPTZ(3),
  last_excursion_at TIMESTAMPTZ(3),
  last_resolution_at TIMESTAMPTZ(3),
  last_resolution_by_id CHAR(24),
  last_resolution_reason VARCHAR(500),
  created_by_id CHAR(24) NOT NULL,
  updated_by_id CHAR(24),
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT pharmacy_cold_storage_units_warehouse_fk
    FOREIGN KEY (company_id, warehouse_id) REFERENCES warehouses(company_id, id) ON DELETE RESTRICT,
  CONSTRAINT pharmacy_cold_storage_units_company_id_id_key UNIQUE (company_id, id),
  CONSTRAINT pharmacy_cold_storage_units_company_warehouse_code_key UNIQUE (company_id, warehouse_id, code),
  CONSTRAINT pharmacy_cold_storage_units_range_check
    CHECK (minimum_temperature_c >= -100 AND maximum_temperature_c <= 100 AND minimum_temperature_c < maximum_temperature_c),
  CONSTRAINT pharmacy_cold_storage_units_log_interval_check
    CHECK (maximum_log_interval_minutes BETWEEN 1 AND 1440),
  CONSTRAINT pharmacy_cold_storage_units_status_check
    CHECK (status IN ('awaiting_reading', 'normal', 'excursion', 'review_required'))
);
CREATE INDEX pharmacy_cold_storage_units_company_status_active_idx
  ON pharmacy_cold_storage_units(company_id, status, is_active);

CREATE TABLE pharmacy_temperature_logs (
  id CHAR(24) PRIMARY KEY,
  company_id CHAR(24) NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  storage_unit_id CHAR(24) NOT NULL,
  temperature_c DECIMAL(5,2) NOT NULL,
  minimum_temperature_c DECIMAL(5,2) NOT NULL,
  maximum_temperature_c DECIMAL(5,2) NOT NULL,
  status VARCHAR(16) NOT NULL,
  quarantined_batch_count INTEGER NOT NULL DEFAULT 0,
  note VARCHAR(500),
  recorded_by_id CHAR(24) NOT NULL,
  recorded_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT pharmacy_temperature_logs_storage_unit_fk
    FOREIGN KEY (company_id, storage_unit_id)
    REFERENCES pharmacy_cold_storage_units(company_id, id) ON DELETE RESTRICT,
  CONSTRAINT pharmacy_temperature_logs_temperature_check CHECK (temperature_c BETWEEN -100 AND 100),
  CONSTRAINT pharmacy_temperature_logs_quarantine_count_check CHECK (quarantined_batch_count >= 0),
  CONSTRAINT pharmacy_temperature_logs_status_check CHECK (status IN ('in_range', 'excursion'))
);
CREATE INDEX pharmacy_temperature_logs_company_unit_history_idx
  ON pharmacy_temperature_logs(company_id, storage_unit_id, recorded_at DESC);
CREATE INDEX pharmacy_temperature_logs_company_status_history_idx
  ON pharmacy_temperature_logs(company_id, status, recorded_at DESC);
