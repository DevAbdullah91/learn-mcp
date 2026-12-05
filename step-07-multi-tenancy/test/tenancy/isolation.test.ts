import { env } from "cloudflare:workers";
import { afterAll, describe, expect, it } from "vitest";
import type { AppEnv } from "../../src/auth";
import { forTenant, withPgClient } from "../../src/db";
import { resolveTenantRoute } from "../../src/tenant-router";

describe("shared and dedicated tenant isolation", () => {
  const appEnv = env as unknown as AppEnv;
  const sharedOrg = `org_isolation_shared_${crypto.randomUUID()}`;
  const dedicatedOrg = `org_isolation_dedicated_${crypto.randomUUID()}`;
  const sharedUrl = appEnv.HYPERDRIVE?.connectionString ?? appEnv.CONNECTOR_DATABASE_URL;
  const dedicatedUrl = appEnv.HYPERDRIVE_TENANT_DEMO.connectionString;
  const sharedOrder = `ORDER-SHARED-${crypto.randomUUID()}`;
  const dedicatedOrder = `ORDER-DEDICATED-${crypto.randomUUID()}`;

  afterAll(async () => {
    await withPgClient(appEnv.DATABASE_URL, async (client) => {
      await client.query("DELETE FROM public.tenants WHERE org_id = $1", [dedicatedOrg]);
      await client.query("DELETE FROM public.orders WHERE org_id = $1", [sharedOrg]);
      await client.query("DELETE FROM public.customers WHERE org_id = $1", [sharedOrg]);
      await client.query("DELETE FROM public.company_settings WHERE org_id = $1", [sharedOrg]);
    });
    await withPgClient(appEnv.TENANT_DATABASE_URL_HYPERDRIVE_TENANT_DEMO, async (client) => {
      await client.query("DELETE FROM public.orders WHERE org_id = $1", [dedicatedOrg]);
      await client.query("DELETE FROM public.customers WHERE org_id = $1", [dedicatedOrg]);
      await client.query("DELETE FROM public.company_settings WHERE org_id = $1", [dedicatedOrg]);
    });
  });

  it("routes each tier to its own database and blocks a missing WHERE with RLS", async () => {
    await withPgClient(appEnv.DATABASE_URL, async (client) => {
      await client.query("INSERT INTO public.tenants (org_id, tier, database_binding) VALUES ($1, 'enterprise', 'HYPERDRIVE_TENANT_DEMO')", [dedicatedOrg]);
    });
    const sharedRoute = await resolveTenantRoute(appEnv, sharedOrg);
    const dedicatedRoute = await resolveTenantRoute(appEnv, dedicatedOrg);
    expect(sharedRoute.databaseUrl).toBe(sharedUrl);
    expect(dedicatedRoute.databaseUrl).toBe(dedicatedUrl);
    expect(sharedRoute.databaseUrl).not.toBe(dedicatedRoute.databaseUrl);

    await forTenant(sharedUrl, sharedOrg, async (client) => {
      await client.query("INSERT INTO public.company_settings (org_id, currency, fiscal_year_start, sales_threshold) VALUES ($1, 'USD', '01-01', 0)", [sharedOrg]);
      await client.query("INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, 'CUST-TEST', 'Shared', $2, 'Test')", [sharedOrg, `${sharedOrg}@test.invalid`]);
      await client.query("INSERT INTO public.orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, 'CUST-TEST', CURRENT_DATE)", [sharedOrg, sharedOrder]);
    });
    await forTenant(dedicatedUrl, dedicatedOrg, async (client) => {
      await client.query("INSERT INTO public.company_settings (org_id, currency, fiscal_year_start, sales_threshold) VALUES ($1, 'EUR', '01-01', 0)", [dedicatedOrg]);
      await client.query("INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, 'CUST-TEST', 'Dedicated', $2, 'Test')", [dedicatedOrg, `${dedicatedOrg}@test.invalid`]);
      await client.query("INSERT INTO public.orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, 'CUST-TEST', CURRENT_DATE)", [dedicatedOrg, dedicatedOrder]);
    });

    // Deliberately omit WHERE: forced RLS must still return only the caller's row.
    const sharedRows = await forTenant(sharedUrl, sharedOrg, async (client) => (await client.query<{ org_id: string }>("SELECT org_id FROM public.company_settings")).rows);
    const dedicatedRows = await forTenant(dedicatedUrl, dedicatedOrg, async (client) => (await client.query<{ org_id: string }>("SELECT org_id FROM public.company_settings")).rows);
    expect(sharedRows.map((row) => row.org_id)).toEqual([sharedOrg]);
    expect(dedicatedRows.map((row) => row.org_id)).toEqual([dedicatedOrg]);
    const guessed = await forTenant(sharedUrl, sharedOrg, async (client) => (await client.query("SELECT org_id FROM public.company_settings WHERE org_id = $1", [dedicatedOrg])).rows);
    expect(guessed).toEqual([]);
    const guessedOrder = await forTenant(sharedUrl, sharedOrg, async (client) => (await client.query("SELECT order_id FROM public.orders WHERE order_id = $1", [dedicatedOrder])).rows);
    expect(guessedOrder).toEqual([]);
    const ownOrder = await forTenant(sharedUrl, sharedOrg, async (client) => (await client.query<{ order_id: string }>("SELECT order_id FROM public.orders WHERE order_id = $1", [sharedOrder])).rows);
    expect(ownOrder.map((row) => row.order_id)).toEqual([sharedOrder]);
  }, 60_000);
});
