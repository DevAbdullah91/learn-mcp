-- Migration 004: Third Normal Form (3NF) + Multi-Tenant Composite Keys
-- Rule: No non-key column may depend on another non-key column (no transitive dependencies).
-- Fixes:
--   - customer_name, customer_email, customer_city depend on customer_id (not order_id) -> public.customers
--   - product_category is extracted into public.categories -> public.products references (org_id, category_id)
--   - Every table carries org_id in its PRIMARY KEY and every FOREIGN KEY so no tenant can reference another.
--   - unit_price on public.order_items is kept as an INTENTIONAL copy so historical sale prices never
--     change when catalog_price in public.products is updated.

CREATE TABLE IF NOT EXISTS public.customers (
  org_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  city TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE IF NOT EXISTS public.categories (
  org_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS public.products (
  org_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  name TEXT NOT NULL,
  catalog_price NUMERIC(10, 2) NOT NULL CHECK (catalog_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES public.categories (org_id, category_id)
);

CREATE TABLE IF NOT EXISTS public.orders (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES public.customers (org_id, customer_id)
);

CREATE TABLE IF NOT EXISTS public.order_items (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_no INTEGER NOT NULL CHECK (line_no > 0),
  product_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, line_no),
  FOREIGN KEY (org_id, order_id) REFERENCES public.orders (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, product_id)
);

-- Populate canonical customers (resolving Karachi Foods's "Karachi" vs "Karachi South" drift to "Karachi")
INSERT INTO public.customers (org_id, customer_id, name, email, city)
SELECT DISTINCT ON (org_id, customer_id)
  org_id,
  customer_id,
  customer_name,
  customer_email,
  CASE WHEN customer_id = 'CUST-01' THEN 'Karachi' ELSE customer_city END
FROM staging.orders_2nf
ORDER BY org_id, customer_id, order_date ASC
ON CONFLICT (org_id, customer_id) DO NOTHING;

INSERT INTO public.categories (org_id, category_id, name)
SELECT DISTINCT
  org_id,
  'CAT-' || UPPER(LEFT(REGEXP_REPLACE(product_category, '[^a-zA-Z0-9]', '', 'g'), 8)),
  product_category
FROM staging.products_2nf
ON CONFLICT (org_id, category_id) DO NOTHING;

INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price)
SELECT
  p.org_id,
  p.product_id,
  c.category_id,
  p.product_name,
  p.catalog_price
FROM staging.products_2nf p
INNER JOIN public.categories c
  ON c.org_id = p.org_id AND c.name = p.product_category
ON CONFLICT (org_id, product_id) DO NOTHING;

INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
SELECT org_id, order_id, customer_id, order_date
FROM staging.orders_2nf
ON CONFLICT (org_id, order_id) DO NOTHING;

INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
SELECT org_id, order_id, line_no, product_id, quantity, unit_price
FROM staging.order_items_2nf
ON CONFLICT (org_id, order_id, line_no) DO NOTHING;
