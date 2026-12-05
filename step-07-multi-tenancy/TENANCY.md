# TENANCY.md — Step 07 isolation decision record

Decision record for how `learn-mcp-step-07` keeps many companies' data apart. Written before the tenant module, per the step's prompt 2. Sources: Neon's multitenancy guide, book lessons 18.9–18.14 and 19.7–19.12, and the field-guide checklists F7 and F9.

## The three isolation models

| | **Pool: shared schema + row-level security** | **Bridge: schema per tenant** | **Silo: database (or Neon project) per tenant** |
|---|---|---|---|
| **How data stays apart** | One set of tables; a policy on `org_id` (set per transaction with `set_config`) filters every query. The database enforces it even if a query forgets its `WHERE`. | One PostgreSQL schema per company (`org_<id>`); each tenant's connection searches only its schema. | One database per company; separate connection (its own Hyperdrive config) per tenant. |
| **Isolation** | Strong for row-level data **if** RLS is forced and every transaction sets the tenant. The guard is one policy away from a mistake in one table. | Stronger at the object level: a wrong query cannot even name another tenant's table. Requires schema-aware connection setup and careful search_path handling. | Strongest: a leak requires crossing a connection boundary. What one tenant's connection cannot reach, no query bug can reveal. |
| **Cost** | Lowest: one branch, one connection pool, one set of backups. | Low: schemas are free, but pooler/search_path handling adds complexity. | Highest: one endpoint (or project) per tenant — free plan fits only a handful; enterprise tiers pay per database. |
| **Migrations** | One run per step. | One run, but every statement must be written to apply across schemas (dynamic DDL or a loop). | One run **per tenant database** — needs a script that migrates all of them, or drift appears (practice question 6). |
| **Noisy neighbour** | Shared: one heavy import competes for the same CPU/connections; needs per-company limits. | Same as pool — schemas share one instance. | Contained: a tenant's load cannot starve another's database. The natural "enterprise tier". |
| **Backups / compliance** | One backup; compliance asks "prove your data never mixes" — answer is the policy + tests. | One backup; easier to hand a tenant its own schema export. | Per-tenant backups and residency; what a regulated retailer's contract asks for. |
| **When the bootcamp uses it** | **Default for every shared-plan company** (steps 5–7 already run this way). | Not chosen: the added connection complexity buys little over RLS for this product. | **Enterprise tier only** — the large retailer in Stockroom's ask that "insists on its own database". |

## Decision

**Shared schema with forced row-level security for all shared-plan companies; a dedicated Neon database behind its own Hyperdrive config for enterprise-tier companies.** The choice is hidden behind one tenant router: no tool knows which tier it is talking to, and both tiers run the same numbered migrations (an npm script applies pending migrations to every tenant database, so no enterprise database drifts behind).

Rationale, in one line each:

- Stockroom's customers are mostly small distributors — one pool keeps the free-plan cost at zero and migrations at one run (pool column above).
- The large retailer's requirement is contractual, not technical — the silo column is exactly what its contract asks for, and only that customer pays for it.
- Schema-per-tenant was rejected: it complicates every connection and every cross-table query while offering only object-level naming as extra safety; RLS already fails closed at the row level, and the cross-tenant suite (prompt 7) proves it.
- Tier is a property of the **company**. The verified token names the company; the server looks up that company's tier in its directory, never in tool input.

## Where this server touches company data, and how each gets the tenant context

| Place | Examples in this server | How the tenant context arrives |
|---|---|---|
| **MCP tools** | `list_orders`, `get_sales_summary`, `create_order`, `answer_business_question`, `compare_designs`, `describe_schema`, `list_company_members`, and the new company tools | `requireMcpAuth` verifies the token → `getActiveMembership` re-reads role from D1 → one `TenantContext` `{ orgId, userId, role, tier }` resolved per request and passed to every handler. **No tool accepts a company or user ID as input.** |
| **Database transactions** | Neon business queries | `forTenant` / tenant router: `set_config('app.tenant_id', …, true)` inside the tool's transaction; RLS policies on business tables filter on it. Authentication and membership queries use D1 and explicit company filters. |
| **Hyperdrive routing** | shared tier → shared config; enterprise tier → dedicated config | Tenant router reads `tenants.tier` (from the token's org) and returns the right connection string; tools never see the difference. |
| **Workers KV** | company settings cache | Keys built only through `tenantKey(ctx, "settings")` → `org:<orgId>:settings`, so two companies can never share an entry. |
| **Durable Object names** (step 11+) | drafts, rate limits | `tenantObjectName(ctx)` → `org:<orgId>:user:<userId>` from verified IDs, never from tool input. |
| **Background messages** (steps 12–15) | queue messages, Workflow params, tasks, events | `TenantEnvelope { orgId, userId, requestId }` carried on every message; the handler re-checks membership before any consequential write. |
| **Logs & errors** | tool errors | Missing and foreign business IDs produce the same company-scoped error. Structured tenant-prefixed audit logging is not implemented in this step. |
| **Auth & sign-in** | Better Auth sessions, OAuth claims | The company is chosen when the user connects (`activeOrganizationId` → `org_id` claim in the token). Switching companies = reconnecting; no tool changes the token's company. |
| **Resources & prompts** | none registered in this sales server | There is no URI handler to probe in Step 07. A later resource or prompt handler must receive the verified tenant context before it is added. |

## Limits written down (as the step requires)

- **Invitations are accepted only by a signed-in user whose verified email matches the invitation** — the server sends no email, so an invitation link alone proves nothing (prompt 5).
- **Invitation delivery and email verification are not configured in this step.** The invitee must already have a verified account and learn about the invitation through a separate channel; newly created unverified accounts cannot accept one yet. The test marks its invitee verified in D1 to exercise the acceptance path.
- **A removed member's token stops working on their next call** — membership and role are re-read from D1 on every request, not trusted from the token's age (prompt 3; book 18.14's "up to 10 minutes" gap is closed by the re-check).
- **No tool switches companies** — the company lives in the verified token; a user in two companies reconnects to work in the other (practice question 4).
- **Background work re-checks rights before acting** — the envelope proves who *started* the work, not who the user is *now* (practice question 5).

## Test results

`npm test` passed after the member input and tenant helper fixes: 19 tests across four files. A later focused run of `test/tenancy/isolation.test.ts` also passed with a guessed order ID. That test uses one shared company and one dedicated company: the router selects different databases, a query with its `WHERE` clause removed returns only the current company's row under RLS, and a guessed company or order ID returns no row. The company tool test covers separate KV settings keys, admin-only writes, invitation acceptance, immediate denial after member removal, and an unauthorized company switch. This server registers no note, resource, or prompt endpoint, so URI probes do not apply to the active server.
