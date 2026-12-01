ALTER TABLE restaurant_orders
  DROP CONSTRAINT IF EXISTS restaurant_orders_kind_check,
  ADD CONSTRAINT restaurant_orders_kind_check
  CHECK (order_kind IN (
    'dining',
    'bar_tab',
    'quick_sale',
    'takeaway',
    'delivery'
  ));
