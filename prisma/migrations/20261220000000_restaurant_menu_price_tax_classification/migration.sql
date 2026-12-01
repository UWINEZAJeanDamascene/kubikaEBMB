ALTER TABLE restaurant_menu_items
  ADD COLUMN IF NOT EXISTS restaurant_price DECIMAL(19, 4),
  ADD COLUMN IF NOT EXISTS restaurant_tax_rate_id CHAR(24),
  ADD COLUMN IF NOT EXISTS classification VARCHAR(8);

ALTER TABLE restaurant_menu_items
  ADD CONSTRAINT restaurant_menu_items_restaurant_tax_rate_fk
  FOREIGN KEY (restaurant_tax_rate_id) REFERENCES tax_rates(id) ON DELETE SET NULL;

ALTER TABLE restaurant_inventory_settings
  ADD COLUMN IF NOT EXISTS unclassified_item_mode VARCHAR(8) NOT NULL DEFAULT 'warn';

ALTER TABLE restaurant_menu_items
  ADD CONSTRAINT restaurant_menu_items_classification_check
  CHECK (classification IS NULL OR classification IN ('goods', 'service'));

UPDATE restaurant_menu_items
SET classification = 'goods'
WHERE stock_mode = 'goods' AND classification IS NULL;

ALTER TABLE restaurant_inventory_settings
  ADD CONSTRAINT restaurant_inventory_settings_unclassified_item_mode_check
  CHECK (unclassified_item_mode IN ('warn', 'block'));

CREATE TABLE restaurant_tax_override_issues (
  id CHAR(24) PRIMARY KEY,
  company_id CHAR(24) NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  menu_item_id CHAR(24),
  product_id CHAR(24) NOT NULL,
  requested_tax_rate_id CHAR(24) NOT NULL,
  product_tax_code VARCHAR(16),
  product_tax_rate DECIMAL(9, 4),
  requested_tax_code VARCHAR(16) NOT NULL,
  requested_tax_rate DECIMAL(9, 4) NOT NULL,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX restaurant_tax_override_issues_company_created_idx
  ON restaurant_tax_override_issues(company_id, created_at DESC);

CREATE INDEX restaurant_tax_override_issues_company_product_created_idx
  ON restaurant_tax_override_issues(company_id, product_id, created_at DESC);
