-- Migration 001: Unnormalized flat sales spreadsheet loaded into staging.flat_sales.
-- Deliberately exhibits repeating customer/product facts, multi-product cells (1NF violation),
-- and an update anomaly where "Karachi Foods" appears under two different city spellings.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.flat_sales (
  row_id SERIAL PRIMARY KEY,
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  -- Multi-product cell (1NF violation): comma-separated items on bundled orders
  items_summary TEXT NOT NULL,
  product_id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  product_category TEXT NOT NULL,
  catalog_price NUMERIC(10, 2) NOT NULL,
  quantity INTEGER NOT NULL,
  unit_price NUMERIC(10, 2) NOT NULL
);

INSERT INTO staging.flat_sales (
  org_id, order_id, order_date,
  customer_id, customer_name, customer_email, customer_city,
  items_summary,
  product_id, product_name, product_category, catalog_price, quantity, unit_price
) VALUES
  -- Q1 2026
  ('org_demo', 'ORD-1001', '2026-01-12', 'CUST-01', 'Karachi Foods', 'orders@karachifoods.pk', 'Karachi',
   'Basmati Rice 25kg (x10 @ 42.00), Cooking Oil 5L (x5 @ 18.00)',
   'PROD-01', 'Basmati Rice 25kg', 'Grains', 45.00, 10, 42.00),
  ('org_demo', 'ORD-1002', '2026-01-25', 'CUST-02', 'Lahore Grocers', 'buy@lahoregrocers.pk', 'Lahore',
   'Cooking Oil 5L (x12 @ 18.50)',
   'PROD-02', 'Cooking Oil 5L', 'Pantry', 19.00, 12, 18.50),
  ('org_demo', 'ORD-1003', '2026-02-08', 'CUST-03', 'Islamabad Mart', 'supply@isbmart.pk', 'Islamabad',
   'Green Tea Tin 1kg (x8 @ 24.00)',
   'PROD-03', 'Green Tea Tin 1kg', 'Beverages', 24.00, 8, 24.00),
  ('org_demo', 'ORD-1004', '2026-02-19', 'CUST-01', 'Karachi Foods', 'orders@karachifoods.pk', 'Karachi',
   'Wheat Flour 50kg (x15 @ 30.00)',
   'PROD-04', 'Wheat Flour 50kg', 'Grains', 31.00, 15, 30.00),
  ('org_demo', 'ORD-1005', '2026-03-05', 'CUST-04', 'Multan Traders', 'ap@multantraders.pk', 'Multan',
   'Red Chili Powder 5kg (x6 @ 22.00)',
   'PROD-05', 'Red Chili Powder 5kg', 'Spices', 22.00, 6, 22.00),

  -- Q2 2026
  ('org_demo', 'ORD-1006', '2026-04-14', 'CUST-02', 'Lahore Grocers', 'buy@lahoregrocers.pk', 'Lahore',
   'Basmati Rice 25kg (x20 @ 44.00)',
   'PROD-01', 'Basmati Rice 25kg', 'Grains', 45.00, 20, 44.00),
  ('org_demo', 'ORD-1007', '2026-05-03', 'CUST-05', 'Peshawar Wholesale', 'desk@peshawarwh.pk', 'Peshawar',
   'Black Tea Bulk 5kg (x10 @ 35.00), Sugar 50kg (x4 @ 38.00)',
   'PROD-06', 'Black Tea Bulk 5kg', 'Beverages', 35.00, 10, 35.00),
  ('org_demo', 'ORD-1008', '2026-05-21', 'CUST-03', 'Islamabad Mart', 'supply@isbmart.pk', 'Islamabad',
   'Cooking Oil 5L (x18 @ 19.00)',
   'PROD-02', 'Cooking Oil 5L', 'Pantry', 19.00, 18, 19.00),
  ('org_demo', 'ORD-1009', '2026-06-11', 'CUST-01', 'Karachi Foods', 'orders@karachifoods.pk', 'Karachi South',
   'Sugar 50kg (x10 @ 38.00)',
   'PROD-07', 'Sugar 50kg', 'Pantry', 38.00, 10, 38.00),

  -- Q3 2026
  ('org_demo', 'ORD-1010', '2026-07-17', 'CUST-04', 'Multan Traders', 'ap@multantraders.pk', 'Multan',
   'Basmati Rice 25kg (x14 @ 45.00)',
   'PROD-01', 'Basmati Rice 25kg', 'Grains', 45.00, 14, 45.00),
  ('org_demo', 'ORD-1011', '2026-08-09', 'CUST-02', 'Lahore Grocers', 'buy@lahoregrocers.pk', 'Lahore',
   'Green Tea Tin 1kg (x12 @ 24.00)',
   'PROD-03', 'Green Tea Tin 1kg', 'Beverages', 24.00, 12, 24.00),
  ('org_demo', 'ORD-1012', '2026-09-18', 'CUST-05', 'Peshawar Wholesale', 'desk@peshawarwh.pk', 'Peshawar',
   'Wheat Flour 50kg (x22 @ 31.00)',
   'PROD-04', 'Wheat Flour 50kg', 'Grains', 31.00, 22, 31.00),

  -- Q4 2026
  ('org_demo', 'ORD-1013', '2026-10-06', 'CUST-01', 'Karachi Foods', 'orders@karachifoods.pk', 'Karachi South',
   'Basmati Rice 25kg (x25 @ 45.00)',
   'PROD-01', 'Basmati Rice 25kg', 'Grains', 45.00, 25, 45.00),
  ('org_demo', 'ORD-1014', '2026-11-12', 'CUST-03', 'Islamabad Mart', 'supply@isbmart.pk', 'Islamabad',
   'Red Chili Powder 5kg (x9 @ 22.00)',
   'PROD-05', 'Red Chili Powder 5kg', 'Spices', 22.00, 9, 22.00),
  ('org_demo', 'ORD-1015', '2026-11-28', 'CUST-02', 'Lahore Grocers', 'buy@lahoregrocers.pk', 'Lahore',
   'Sugar 50kg (x16 @ 38.00)',
   'PROD-07', 'Sugar 50kg', 'Pantry', 38.00, 16, 38.00),
  ('org_demo', 'ORD-1016', '2026-12-02', 'CUST-04', 'Multan Traders', 'ap@multantraders.pk', 'Multan',
   'Black Tea Bulk 5kg (x7 @ 35.00)',
   'PROD-06', 'Black Tea Bulk 5kg', 'Beverages', 35.00, 7, 35.00);
