import type { AppEnv } from "./auth";
import { withPgClient } from "./db";
import type { TenantTier } from "./tenant";

/** Where one company's data lives, as resolved for a single request. */
export interface TenantRoute {
  databaseUrl: string;
  tier: TenantTier;
}

interface TenantDirectoryRow {
  tier: string;
  database_binding: string;
}

/**
 * Pick the database for this company's request (TENANCY.md decision).
 *
 * Shared-tier companies use the shared Hyperdrive config, exactly as in step
 * 6. An enterprise company's directory row names the Worker binding of its
 * own Hyperdrive config, which points at its own Neon database. The binding
 * name is data, so promoting a company to enterprise means adding a config
 * and a row — never a code change.
 *
 * index.ts calls this once per request and hands the URL to every tool, so
 * no tool code knows which tier it is using.
 */
export async function resolveTenantRoute(env: AppEnv, orgId: string): Promise<TenantRoute> {
  const sharedUrl = env.HYPERDRIVE?.connectionString ?? env.CONNECTOR_DATABASE_URL ?? "";
  if (!sharedUrl) {
    throw new Error("Missing shared database connection (HYPERDRIVE or CONNECTOR_DATABASE_URL)");
  }

  const rows = await withPgClient(sharedUrl, async (client) => {
    const res = await client.query<TenantDirectoryRow>(
      "SELECT tier, database_binding FROM public.tenants WHERE org_id = $1;",
      [orgId],
    );
    return res.rows;
  });

  const row = rows[0];
  // No row, or an explicit shared row: the shared database.
  if (!row || row.tier === "shared") {
    return { databaseUrl: sharedUrl, tier: "shared" };
  }
  if (row.tier !== "enterprise") {
    throw new Error(`Unknown tenant tier "${row.tier}" for company ${orgId}`);
  }

  // The directory stores a binding NAME, so the lookup is dynamic: the
  // dedicated config is configuration, not a field this code knows about.
  const binding = (env as unknown as Record<string, unknown>)[row.database_binding] as
    | { connectionString?: string }
    | undefined;
  const dedicatedUrl = binding?.connectionString;
  if (!dedicatedUrl) {
    throw new Error(
      `Company ${orgId} is enterprise but binding "${row.database_binding}" is not configured on this Worker`,
    );
  }
  return { databaseUrl: dedicatedUrl, tier: "enterprise" };
}
