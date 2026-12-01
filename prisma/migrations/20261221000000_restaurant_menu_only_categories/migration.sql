ALTER TABLE restaurant_menu_categories
  ADD COLUMN name VARCHAR(120);

UPDATE restaurant_menu_categories menu_category
SET name = product_category.name
FROM categories product_category
WHERE product_category.id = menu_category.category_id
  AND product_category.company_id = menu_category.company_id;

UPDATE restaurant_menu_categories
SET name = 'Menu section ' || LEFT(id, 6)
WHERE name IS NULL;

ALTER TABLE restaurant_menu_items
  ADD COLUMN restaurant_menu_category_id CHAR(24);

INSERT INTO restaurant_menu_categories (
  id,
  company_id,
  category_id,
  name,
  is_enabled,
  display_order,
  grid_columns,
  button_color,
  created_at,
  updated_at
)
SELECT
  SUBSTRING(MD5(menu_item.company_id || ':' || product.category_id), 1, 24),
  menu_item.company_id,
  product.category_id,
  COALESCE(product_category.name, 'Menu section'),
  TRUE,
  0,
  4,
  NULL,
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM restaurant_menu_items menu_item
JOIN products product
  ON product.id = menu_item.product_id
 AND product.company_id = menu_item.company_id
LEFT JOIN categories product_category
  ON product_category.id = product.category_id
 AND product_category.company_id = product.company_id
WHERE NOT EXISTS (
  SELECT 1
  FROM restaurant_menu_categories existing
  WHERE existing.company_id = menu_item.company_id
    AND existing.category_id = product.category_id
)
ON CONFLICT (company_id, category_id) DO NOTHING;

UPDATE restaurant_menu_items menu_item
SET restaurant_menu_category_id = menu_category.id
FROM products product,
     restaurant_menu_categories menu_category
WHERE product.id = menu_item.product_id
  AND product.company_id = menu_item.company_id
  AND menu_category.company_id = menu_item.company_id
  AND menu_category.category_id = product.category_id;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM restaurant_menu_items
    WHERE restaurant_menu_category_id IS NULL
  ) THEN
    RAISE EXCEPTION 'Restaurant menu category migration could not map every existing menu item';
  END IF;
END;
$$;

ALTER TABLE restaurant_menu_categories
  ALTER COLUMN name SET NOT NULL,
  DROP CONSTRAINT IF EXISTS restaurant_menu_categories_company_category_key,
  DROP COLUMN category_id;

ALTER TABLE restaurant_menu_items
  ALTER COLUMN restaurant_menu_category_id SET NOT NULL,
  ADD CONSTRAINT restaurant_menu_items_company_menu_category_fk
    FOREIGN KEY (company_id, restaurant_menu_category_id)
    REFERENCES restaurant_menu_categories(company_id, id)
    ON DELETE RESTRICT;

CREATE INDEX restaurant_menu_items_company_menu_category_order_idx
  ON restaurant_menu_items(company_id, restaurant_menu_category_id, display_order);
