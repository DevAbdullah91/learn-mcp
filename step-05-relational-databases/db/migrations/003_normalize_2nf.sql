-- Migration 003: Second Normal Form (2NF)
-- Rule: In a table with composite key (org_id, order_id, line_no), every non-key column must
-- depend on the WHOLE key, not part of it.
-- Fixes:
--   - order_date, customer_* depend only on (org_id, order_id) -> staging.orders_2nf
--   - product_name, product_category, catalog_price depend only on (org_id, product_id) -> staging.products_2nf
--   - quantity and unit_price depend on the full line key -> staging.order_items_2nf

CREATE TABLE IF NOT EXISTS staging.orders_2nf (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  PRIMARY KEY (org_id, order_id)
);

CREATE TABLE IF NOT EXISTS staging.products_2nf (
  org_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  product_category TEXT NOT NULL,
  catalog_price NUMERIC(10, 2) NOT NULL CHECK (catalog_price >= 0),
  PRIMARY KEY (org_id, product_id)
);

CREATE TABLE IF NOT EXISTS staging.order_items_2nf (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_no INTEGER NOT NULL CHECK (line_no > 0),
  product_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, line_no),
  FOREIGN KEY (org_id, order_id) REFERENCES staging.orders_2nf (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES staging.products_2nf (org_id, product_id)
);

INSERT INTO staging.orders_2nf (org_id, order_id, order_date, customer_id, customer_name, customer_email, customer_city)
SELECT DISTINCT ON (org_id, order_id)
  org_id, order_id, order_date, customer_id, customer_name, customer_email, customer_city
FROM staging.sales_1nf
ORDER BY org_id, order_id, line_no ASC
ON CONFLICT (org_id, order_id) DO NOTHING;

INSERT INTO staging.products_2nf (org_id, product_id, product_name, product_category, catalog_price)
SELECT DISTINCT ON (org_id, product_id)
  org_id, product_id, product_name, product_category, catalog_price
FROM staging.sales_1nf
ORDER BY org_id, product_id, order_date DESC
ON CONFLICT (org_id, product_id) DO NOTHING;

INSERT INTO staging.order_items_2nf (org_id, order_id, line_no, product_id, quantity, unit_price)
SELECT org_id, order_id, line_no, product_id, quantity, unit_price
FROM staging.sales_1nf
ON CONFLICT (org_id, order_id, line_no) DO NOTHING;
