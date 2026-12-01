CREATE TABLE IF NOT EXISTS restaurant_modifier_stock_effects (
  id CHAR(24) PRIMARY KEY,
  company_id CHAR(24) NOT NULL,
  modifier_option_id CHAR(24) NOT NULL,
  product_id CHAR(24) NOT NULL,
  effect_type VARCHAR(8) NOT NULL CHECK (effect_type IN ('consume', 'remove')),
  quantity DECIMAL(19, 6) NOT NULL CHECK (quantity > 0),
  unit_code VARCHAR(24) NOT NULL,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT restaurant_modifier_stock_effects_option_product_effect_key
    UNIQUE (company_id, modifier_option_id, product_id, effect_type)
);

CREATE INDEX IF NOT EXISTS restaurant_modifier_stock_effects_option_idx
  ON restaurant_modifier_stock_effects(company_id, modifier_option_id);

CREATE INDEX IF NOT EXISTS restaurant_modifier_stock_effects_product_idx
  ON restaurant_modifier_stock_effects(company_id, product_id);

ALTER TABLE restaurant_stock_commitments
  DROP CONSTRAINT IF EXISTS restaurant_stock_commitments_company_item_product_warehouse_key;

ALTER TABLE restaurant_stock_commitments
  ADD CONSTRAINT restaurant_stock_commitments_item_product_wh_source_key
    UNIQUE (company_id, order_item_id, product_id, warehouse_id, source_type);
