Live MCP URL: https://learn-mcp-step-05.mcp-step01.workers.dev/mcp

# Step 05 Notes: `learn-mcp-step-05`

## What Was Built

- **Neon Postgres Business Database (`src/db.ts`, `db/migrate.ts`, `db/seed.ts`):**
  - D1 (`learn-mcp-step-05-auth`) remains strictly for Better Auth (users, sessions, organizations, members, OAuth).
  - Removed the `NOTES` KV binding and notes tools; replaced them with `pg` (`node-postgres`) connecting to Neon Postgres via `DATABASE_URL`. Every `Client` attaches an `error` listener so dropped connections log cleanly instead of crashing the request.
  - Added a numbered SQL migration runner (`npm run db:migrate`) that applies `db/migrations/*.sql` in order and records applied files in `public.schema_migrations`.
  - Added `npm run db:seed -- <org_id>` to copy the `org_demo` dataset into your signed-in company.
- **Three Read-Only, Company-Scoped Tools (`src/mcp-server.ts`):**
  - `describe_schema`: returns table names, columns, primary keys, and foreign keys for `public` and `staging` (no sample rows).
  - `answer_business_question`: fixed, parameterized SQL for 10 named business questions (`monthly_revenue`, `top_products`, `best_customers`, etc.) scoped by `org_id`.
  - `compare_designs`: compares `staging.flat_sales` against the 3NF tables to highlight update and 1NF anomalies.

## Normalization Walkthrough (1NF → 2NF → 3NF)

1. **Unnormalized Staging (`001_staging_flat_sales.sql` → `staging.flat_sales`):**
   - Stores one row per order with repeating customer details (`customer_name`, `customer_email`, `customer_city`), repeating product details (`product_name`, `product_category`, `catalog_price`), and comma-separated multi-product cells (`items_summary`).
   - **Anomalies:**
     - *Update anomaly:* `Karachi Foods` drifted between `'Karachi'` and `'Karachi South'` across rows.
     - *Insert anomaly:* You cannot add a new product or customer without creating an order.
     - *Delete anomaly:* Deleting a customer's only order deletes their contact details too.
2. **First Normal Form (`002_normalize_1nf.sql` → `staging.sales_1nf`):**
   - **Rule:** Every cell must hold one atomic value (no repeating groups).
   - **Broken column:** `items_summary` held multiple products in one cell on `ORD-1001` and `ORD-1007`.
   - **Fix:** Split each item into its own atomic row keyed by `(org_id, order_id, line_no)`.
3. **Second Normal Form (`003_normalize_2nf.sql` → `staging.orders_2nf`, `products_2nf`, `order_items_2nf`):**
   - **Rule:** In a composite-key table `(org_id, order_id, line_no)`, every non-key column must depend on the **whole** key.
   - **Broken columns:** `order_date` and `customer_*` depended only on `order_id`; `product_name`, `product_category`, and `catalog_price` depended only on `product_id`.
   - **Fix:** Moved order/customer columns to `orders_2nf`, product columns to `products_2nf`, and left `quantity` + `unit_price` on `order_items_2nf`.
4. **Third Normal Form (`004_normalize_3nf.sql` → `public.customers`, `categories`, `products`, `orders`, `order_items`):**
   - **Rule:** No non-key column may depend on another non-key column (no transitive dependencies).
   - **Broken columns:** `customer_name`, `customer_email`, and `customer_city` depended on `customer_id` (not `order_id`), and `product_category` depended on category identity.
   - **Fix:** Extracted `public.customers` and `public.categories`, added `org_id` to **every** primary key `(org_id, ...)` and composite foreign key, plus `NOT NULL`, `CHECK`, and `UNIQUE` constraints.
   - **Copy on purpose:** `unit_price` stays on `public.order_items` so historical invoices never change when `public.products.catalog_price` is updated.

## Entity-Relationship Diagram (3NF)

```mermaid
erDiagram
  customers ||--o{ orders : places
  orders ||--|{ order_items : contains
  categories ||--o{ products : classifies
  products ||--o{ order_items : "ordered as"

  customers {
    text org_id PK
    text customer_id PK
    text name
    text email
    text city
  }
  categories {
    text org_id PK
    text category_id PK
    text name
  }
  products {
    text org_id PK
    text product_id PK
    text category_id FK
    text name
    numeric catalog_price
  }
  orders {
    text org_id PK
    text order_id PK
    text customer_id FK
    date order_date
  }
  order_items {
    text org_id PK
    text order_id PK,FK
    int line_no PK
    text product_id FK
    int quantity
    numeric unit_price
  }
```

## Run, Migrate, Seed, Test, and Deploy

From `step-05-relational-databases/`:

```powershell
# 1. Apply Neon SQL migrations (001 through 004)
npm run db:migrate

# 2. Typecheck and run real-DB integration tests
npm run typecheck
npm test

# 3. Set production secrets and deploy
npx wrangler secret put BETTER_AUTH_SECRET
npx wrangler secret put DATABASE_URL
npm run deploy

# 4. After signing in once, copy sample data into your company's org_id
npm run db:seed -- <your_org_id>
```

## Five Test Prompts for Claude & ChatGPT

1. **Explain schema:** *"Use `describe_schema` to explain how our sales tables are structured and how tenant isolation is enforced in the keys."*
2. **Monthly revenue:** *"What was our monthly revenue across the year?"*
3. **Top products:** *"Which products generated the most revenue, and how many units of each sold?"*
4. **Best customers:** *"Who are our best customers by total spend?"*
5. **Flat vs. 3NF anomaly:** *"Use `compare_designs` (`customer_cities`) to show why the old spreadsheet gave Karachi Foods two different cities."*
