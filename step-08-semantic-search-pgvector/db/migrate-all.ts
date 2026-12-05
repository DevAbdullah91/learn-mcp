import { Client } from "pg";
import { applyMigrations, loadVars } from "./run-migrations";

/**
 * Apply the numbered migrations to EVERY tenant database:
 *   1. the shared database (which also holds the tenants directory), then
 *   2. each enterprise company's dedicated database, discovered from the
 *      directory and connected through its TENANT_DATABASE_URL_<BINDING>
 *      variable (the owner URL, read from .dev.vars or the environment).
 *
 * The tenants directory is the source of truth for which databases exist,
 * so a row without its URL fails loudly instead of drifting.
 */
async function main() {
  const vars = await loadVars();
  const sharedUrl = vars.get("DIRECT_DATABASE_URL") ?? vars.get("DATABASE_URL");
  if (!sharedUrl) {
    throw new Error("Missing DATABASE_URL (or DIRECT_DATABASE_URL) in environment or .dev.vars.");
  }

  await applyMigrations(sharedUrl, vars, "shared");

  const client = new Client({ connectionString: sharedUrl });
  client.on("error", (err) => {
    console.error("Tenant directory client error:", err);
  });
  await client.connect();
  let enterprise: Array<{ org_id: string; database_binding: string }>;
  try {
    const res = await client.query<{ org_id: string; database_binding: string }>(
      "SELECT org_id, database_binding FROM public.tenants WHERE tier = 'enterprise' ORDER BY org_id;",
    );
    enterprise = res.rows;
  } finally {
    await client.end().catch(() => {});
  }

  if (enterprise.length === 0) {
    console.log("No enterprise tenant databases; shared is up to date.");
    return;
  }

  for (const row of enterprise) {
    if (!row.database_binding) {
      throw new Error(
        `Tenant ${row.org_id} is enterprise but has no database_binding in public.tenants.`,
      );
    }
    const key = `TENANT_DATABASE_URL_${row.database_binding}`;
    const tenantUrl = vars.get(key);
    if (!tenantUrl) {
      throw new Error(
        `Tenant ${row.org_id} needs ${key} in .dev.vars (the owner connection string for its dedicated database).`,
      );
    }
    await applyMigrations(tenantUrl, vars, row.org_id);
  }
}

main().catch((err) => {
  console.error("Migration failed:", err);
  process.exitCode = 1;
});
