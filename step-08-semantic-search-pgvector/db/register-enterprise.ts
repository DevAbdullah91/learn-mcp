import { withPgClient } from "../src/db";
import { loadVars } from "./run-migrations";

async function main(): Promise<void> {
  const orgId = process.argv[2];
  if (!orgId || !/^org_[a-zA-Z0-9_-]+$/.test(orgId)) {
    throw new Error("Usage: npm run tenant:register -- <enterprise_org_id>");
  }
  const vars = await loadVars();
  const url = vars.get("DATABASE_URL");
  if (!url) throw new Error("Missing Step 08 shared DATABASE_URL in ignored .dev.vars.");
  await withPgClient(url, async (client) => {
    await client.query(
      `INSERT INTO public.tenants (org_id, tier, database_binding)
       VALUES ($1, 'enterprise', 'HYPERDRIVE_TENANT_DEMO')
       ON CONFLICT (org_id) DO UPDATE
       SET tier = 'enterprise', database_binding = 'HYPERDRIVE_TENANT_DEMO'`,
      [orgId],
    );
  });
  console.log(`Registered ${orgId} as an enterprise tenant routed to tenant_demo.`);
}

main().catch((error) => {
  console.error("Tenant registration failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
