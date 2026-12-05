Live MCP URL: https://learn-mcp-step-06.mcp-step01.workers.dev/mcp

# Step 06 Notes: `learn-mcp-step-06`

## What Was Built

- **Hyperdrive in front of Neon (`wrangler.jsonc`, `src/index.ts`):**
  - Hyperdrive config `learn-mcp-step-06` (id `f7911c7d1e9646308eb704880e2a812e`) with **query caching off**, origin = the Neon pooler endpoint as the `stockroom_app` role.
  - The Worker resolves its connection with `resolveBusinessDatabaseUrl()`: `env.HYPERDRIVE.connectionString` in production, `CONNECTOR_DATABASE_URL` in local dev and tests. It never holds the owner URL, so an owner connection (which has `BYPASSRLS`) is impossible from the Worker.
  - Production secrets: only `BETTER_AUTH_SECRET` (`npx wrangler secret list` proves there is no direct connection string — every production query goes through the Hyperdrive binding).
- **Two database roles (`db/migrations/005_connector_role.sql`):**
  - `neondb_owner` runs migrations and seeds; `stockroom_app` is the connector the server uses — `NOBYPASSRLS`, `NOCREATEROLE`, no schema-change rights, read/write only on business tables.
  - A test reads `pg_roles.rolbypassrls` for `stockroom_app` and fails if it is ever true (a role created in the Neon console/API would join `neon_superuser` and skip every policy).
- **Row-level security (`006_rls_policies.sql`, `007_staging_read_grants.sql`):**
  - `ENABLE` + `FORCE ROW LEVEL SECURITY` on `customers`, `categories`, `products`, `orders`, `order_items`, with a policy for `PUBLIC` using `USING`/`WITH CHECK` on `org_id = NULLIF(current_setting('app.tenant_id', true), '')` — a query with no company set sees nothing (fails closed).
  - `FORCE` matters: the table owner would otherwise skip the policies, which would break seed and migration scripts, so those scripts set `app.tenant_id` themselves (`src/seed-org.ts`, `db/migrate.ts`).
  - `forTenant(url, orgId, fn)` (`src/db.ts`) opens a transaction, `set_config('app.tenant_id', $1, true)` with the company from the verified token, runs the tool's queries and commits. The local setting dies with the transaction, so a pooled connection never carries a company over to the next request.
  - Gaps from lesson 19.10 closed: identical "not found" errors whether a row is missing or belongs to another company; no `SECURITY DEFINER` functions and no non-`security_invoker` views for the connector; neither role may `TRUNCATE` (RLS does not apply to `TRUNCATE`); `staging.flat_sales` is readable by the connector (migration 007) but carries no other-company rows in practice and is never used as a tenant data source.
- **New tools (`src/mcp-server.ts`):**
  - `list_orders` — filters (date range, customer, product) and keyset cursor pagination (`order_date|order_id`), `limit` 1–100, returns a page plus `nextCursor` so results stay inside the model's context.
  - `get_sales_summary` — totals grouped by `month`, `product` or `customer`, with optional date range.
  - `create_order` — strict Zod validation, duplicate-line rejection, price copied from `catalog_price` into `unit_price` at write time, header + lines inserted in **one** `forTenant` transaction, `readOnlyHint: false` / `destructiveHint: false` annotations, recoverable `toolErrors` (never opaque throws).

## Which Check Catches Which Bug

The data matrix (`test/index.test.ts`, the "data matrix" test) acts as one company against every table and every tool, and three bugs were planted in turn:

| Planted bug | Caught by | How |
| --- | --- | --- |
| Policy with `WITH CHECK (true)` on `orders` | **The matrix** | The plant let Dave's session insert a row belonging to Eve's company (`MATRIX-BUG-1`). The matrix, now acting as Eve, saw that row (`plantedLeakObserved === 1`), which must never happen. After `ROLLBACK` restored the real policy, the same write was refused with the RLS error. |
| A query running **outside** `forTenant` (no company set) | **The matrix** | With `FORCE` RLS and no `app.tenant_id`, every row is hidden — Dave's own orders vanished (0 instead of 16). The matrix fails on the missing rows, i.e. it catches the bug as a *fail-closed* outage. |
| A tool query with **no `org_id` in its `WHERE`**, run *inside* `forTenant` | **Not the matrix — the query check** | RLS still hides the other company's rows, so the matrix sees a clean, plausible result and passes. The query check scans `src/mcp-server.ts` (imported with Vite `?raw`): every `SELECT ... FROM public...` block must match `org_id = $N` (or a correlated `x.org_id = y.org_id`), and every `INSERT INTO public...` must carry `org_id`. The unfiltered `SELECT org_id FROM public.orders` fails the check. |

So: **the matrix catches broken isolation (bugs 1 and 2); only the query check catches a missing tenant filter that RLS silently compensates for (bug 3).** The matrix is also the reason the plant for bug 1 used `WITH CHECK (true)` rather than dropping `WITH CHECK` entirely — with no `WITH CHECK`, PostgreSQL falls back to `USING` and nothing leaks.

## Production Verification (2026-12-04)

- `npm run typecheck` and `npm test`: **5 tests pass** (schema/questions/compare, list+create with keyset paging, connector `NOBYPASSRLS`, the RLS cleanup, and the data matrix with all three plants + the source-scan query check).
- `npx wrangler d1 migrations apply learn-mcp-step-06-auth --remote`: auth schema applied.
- `npm run db:migrate`: migrations 001–007 all current on the Neon branch Hyperdrive points at.
- `npm run deploy`: deployed; `/.well-known/oauth-authorization-server` serves metadata; `/mcp` answers `401` with the correct `WWW-Authenticate` challenge.
- Full end-to-end against the live URL (script in the session temp dir): dynamic client registration → sign-up → authorize → consent → token → `tools/list` (all 7 tools) → `list_orders` → `get_sales_summary`. A freshly signed-up company saw **0 rows** while `org_demo` has 16 — row-level security is enforced in production through Hyperdrive.

### How to confirm requests go through Hyperdrive

1. `npx wrangler secret list` — only `BETTER_AUTH_SECRET`; no `DATABASE_URL`/`CONNECTOR_DATABASE_URL` exists on the Worker, so the only path to Neon is `env.HYPERDRIVE.connectionString`.
2. `npx wrangler hyperdrive get f7911c7d1e9646308eb704880e2a812e` — origin user `stockroom_app`, `caching.disabled: true`.
3. The deploy output lists `env.HYPERDRIVE (f7911c7d…)` as a binding.
4. Locally, `npm run dev` logs connect through `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` from `.dev.vars` (git-ignored), never through a plain `DATABASE_URL`.

## Try It in Claude and ChatGPT

Add the live `/mcp` URL as a custom connector (OAuth discovers automatically), sign in, pick your company, then try:

1. **Page through orders:** *"List our 10 most recent orders with customer names and totals, then show me the next page."* (exercises `list_orders` keyset paging)
2. **Summaries:** *"What did we sell each month this year, and which products did best?"* (exercises `get_sales_summary` by month and product)
3. **Create an order:** *"Create an order for CUST-01: 3 × PROD-01 and 2 × PROD-04, and confirm the total."* (exercises `create_order` — check the total = 3×45.00 + 2×19.00)
4. **Cross-company probe:** ask for a customer or order ID you know belongs to another test company — the answer must be the same "not found" as a genuinely missing row.

Save the screenshots as `claude.png` and `chatgpt.png` in this folder.

## Run, Test, Deploy

From `step-06-neon-production/`:

```powershell
# 1. Apply Neon SQL migrations (001 through 007) — owner role, from .dev.vars
npm run db:migrate

# 2. Typecheck and run the full suite (data matrix + planted bugs included)
npm run typecheck
npm test

# 3. D1 auth schema (remote) + production secret + deploy
npx wrangler d1 migrations apply learn-mcp-step-06-auth --remote
npx wrangler secret put BETTER_AUTH_SECRET
npm run deploy

# 4. After your first sign-in, copy sample sales data into your company
npm run db:seed -- <your_org_id>
```

Practice: _[answer the ten questions on your own first, then record your letters here, e.g. `1 B, 2 C, …`]_

Reflection: _[write your three lines here in your own words — what you learned, what was hard and how you got past it, what you will learn next on your own]_
