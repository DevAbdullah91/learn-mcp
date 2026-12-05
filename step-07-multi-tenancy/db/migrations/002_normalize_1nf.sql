-- Migration 002: First Normal Form (1NF)
-- Rule: Every cell holds one atomic value; no multi-product strings or repeating groups.
-- Fixes: Replaces `items_summary` (which held two products in one cell on ORD-1001 and ORD-1007)
-- with one atomic row per order line, keyed by (org_id, order_id, line_no).

CREATE TABLE IF NOT EXISTS staging.sales_1nf (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_no INTEGER NOT NULL CHECK (line_no > 0),
  order_date DATE NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  product_category TEXT NOT NULL,
  catalog_price NUMERIC(10, 2) NOT NULL CHECK (catalog_price >= 0),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, line_no)
);

-- Copy single-item rows as line_no = 1
INSERT INTO staging.sales_1nf (
  org_id, order_id, line_no, order_date,
  customer_id, customer_name, customer_email, customer_city,
  product_id, product_name, product_category, catalog_price, quantity, unit_price
)
SELECT
  org_id, order_id, 1, order_date,
  customer_id, customer_name, customer_email, customer_city,
  product_id, product_name, product_category, catalog_price, quantity, unit_price
FROM staging.flat_sales
ON CONFLICT (org_id, order_id, line_no) DO NOTHING;

-- Expand the bundled second items from ORD-1001 and ORD-1007 into atomic line_no = 2 rows
INSERT INTO staging.sales_1nf (
  org_id, order_id, line_no, order_date,
  customer_id, customer_name, customer_email, customer_city,
  product_id, product_name, product_category, catalog_price, quantity, unit_price
) VALUES
  ('org_demo', 'ORD-1001', 2, '2026-01-12', 'CUST-01', 'Karachi Foods', 'orders@karachifoods.pk', 'Karachi',
   'PROD-02', 'Cooking Oil 5L', 'Pantry', 19.00, 5, 18.00),
  ('org_demo', 'ORD-1007', 2, '2026-05-03', 'CUST-05', 'Peshawar Wholesale', 'desk@peshawarwh.pk', 'Peshawar',
   'PROD-07', 'Sugar 50kg', 'Pantry', 38.00, 4, 38.00)
ON CONFLICT (org_id, order_id, line_no) DO NOTHING;
