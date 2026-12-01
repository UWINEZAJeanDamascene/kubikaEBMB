CREATE TABLE pharmacy_controlled_ledger_entries (
  id CHAR(24) PRIMARY KEY,
  company_id CHAR(24) NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  register_id CHAR(24),
  warehouse_id CHAR(24) NOT NULL,
  product_id CHAR(24) NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  movement_type VARCHAR(16) NOT NULL,
  quantity DECIMAL(19,4) NOT NULL,
  balance_after DECIMAL(19,4) NOT NULL,
  source_key VARCHAR(100) UNIQUE,
  batch_no VARCHAR(120),
  prescription_id CHAR(24),
  prescription_number VARCHAR(80),
  prescription_line_id CHAR(24),
  patient_name VARCHAR(160),
  patient_code VARCHAR(40),
  prescriber_name VARCHAR(160),
  prescriber_license VARCHAR(80),
  controlled_reference VARCHAR(120),
  reason VARCHAR(500),
  recorded_by_id CHAR(24),
  occurred_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT pharmacy_controlled_ledger_movement_type_check
    CHECK (movement_type IN ('OPENING', 'RECEIPT', 'ADJUSTMENT', 'DISPENSE')),
  CONSTRAINT pharmacy_controlled_ledger_balance_nonnegative_check
    CHECK (balance_after >= 0)
);

CREATE INDEX pharmacy_controlled_ledger_product_history_idx
  ON pharmacy_controlled_ledger_entries (company_id, warehouse_id, product_id, created_at DESC);
CREATE INDEX pharmacy_controlled_ledger_register_history_idx
  ON pharmacy_controlled_ledger_entries (company_id, register_id, created_at DESC);
CREATE INDEX pharmacy_controlled_ledger_movement_history_idx
  ON pharmacy_controlled_ledger_entries (company_id, movement_type, occurred_at DESC);
CREATE UNIQUE INDEX pharmacy_controlled_ledger_one_opening_idx
  ON pharmacy_controlled_ledger_entries (company_id, warehouse_id, product_id)
  WHERE movement_type = 'OPENING';

-- Establish a starting balance for controlled medicine already in stock. The
-- first dispensing after this migration can then append a true running balance.
INSERT INTO pharmacy_controlled_ledger_entries (
  id, company_id, warehouse_id, product_id, movement_type, quantity,
  balance_after, reason, occurred_at, created_at
)
SELECT
  substr(md5('pharmacy-controlled-opening:' || sl.company_id || ':' || sl.warehouse_id || ':' || sl.product_id), 1, 24),
  sl.company_id,
  sl.warehouse_id,
  sl.product_id,
  'OPENING',
  sl.qty_on_hand,
  sl.qty_on_hand,
  'System opening balance captured when controlled-substance ledger was enabled.',
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM stock_levels sl
JOIN products p
  ON p.id = sl.product_id
 AND p.company_id = sl.company_id
WHERE sl.qty_on_hand > 0
  AND (
    lower(COALESCE(p.custom_fields #>> '{pharmacy,prescriptionStatus}', '')) = 'restricted'
    OR lower(COALESCE(p.custom_fields #>> '{pharmacy,restrictedStatus}', 'false')) = 'true'
  )
ON CONFLICT DO NOTHING;
