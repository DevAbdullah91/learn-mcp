import { env } from "cloudflare:workers";
import { afterAll, describe, expect, it } from "vitest";
import type { AppEnv } from "../src/auth";
import { withPgClient } from "../src/db";
import { resolveTenantRoute } from "../src/tenant-router";

/**
 * The router picks each company's database from the tenants directory
 * (TENANCY.md). Tools never see this: index.ts resolves the route once per
 * request, so these tests call the router directly.
 */
describe("tenant router", () => {
  const appEnv = env as unknown as AppEnv;
  // A unique id per run, so a leftover row from a crashed run cannot collide.
  const enterpriseOrgId = `org_router_${Date.now().toString(36)}`;
  const missingBindingOrgId = `org_router_missing_${Date.now().toString(36)}`;

  const sharedUrl = appEnv.HYPERDRIVE?.connectionString ?? appEnv.CONNECTOR_DATABASE_URL;

  afterAll(async () => {
    await withPgClient(appEnv.DATABASE_URL, async (client) => {
      await client.query("DELETE FROM public.tenants WHERE org_id = ANY($1::text[]);", [
        [enterpriseOrgId, missingBindingOrgId],
      ]);
    });
  }, 30_000);

  it("routes a company with no directory row to the shared database", async () => {
    const route = await resolveTenantRoute(appEnv, "org_absolutely_never_registered");
    expect(route.tier).toBe("shared");
    expect(route.databaseUrl).toBe(sharedUrl);
  });

  it("routes an enterprise company to its dedicated database binding", async () => {
    // Only migrations/admin scripts write the directory; the connector reads it.
    await withPgClient(appEnv.DATABASE_URL, async (client) => {
      await client.query(
        "INSERT INTO public.tenants (org_id, tier, database_binding) VALUES ($1, 'enterprise', 'HYPERDRIVE_TENANT_DEMO');",
        [enterpriseOrgId],
      );
    });

    const route = await resolveTenantRoute(appEnv, enterpriseOrgId);
    expect(route.tier).toBe("enterprise");
    expect(route.databaseUrl).toBe(appEnv.HYPERDRIVE_TENANT_DEMO.connectionString);
    // The whole point: a different database than the shared pool.
    expect(route.databaseUrl).not.toBe(sharedUrl);
  });

  it("fails loudly when the directory names a binding the Worker does not have", async () => {
    await withPgClient(appEnv.DATABASE_URL, async (client) => {
      await client.query(
        "INSERT INTO public.tenants (org_id, tier, database_binding) VALUES ($1, 'enterprise', 'HYPERDRIVE_TENANT_MISSING');",
        [missingBindingOrgId],
      );
    });

    await expect(resolveTenantRoute(appEnv, missingBindingOrgId)).rejects.toThrow(
      /HYPERDRIVE_TENANT_MISSING/,
    );
  });

  it("lets the connector read the directory but never write it", async () => {
    const result = await withPgClient(appEnv.CONNECTOR_DATABASE_URL, async (client) => {
      const read = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM public.tenants;");
      let writeError = "";
      try {
        await client.query(
          "INSERT INTO public.tenants (org_id, tier, database_binding) VALUES ('org_intruder', 'enterprise', 'HYPERDRIVE_TENANT_DEMO');",
        );
      } catch (err) {
        writeError = err instanceof Error ? err.message : String(err);
      }
      return { read: read.rows[0]!.n, writeError };
    });

    expect(result.read).toBeGreaterThanOrEqual(0);
    expect(result.writeError).toMatch(/permission denied/i);
  });
});
