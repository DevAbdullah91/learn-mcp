import { withPgClient } from "../src/db";
import { seedOrgFromDemo } from "../src/seed-org";
import { loadVars } from "./run-migrations";

async function main(): Promise<void> {
  const targetOrgId = process.argv[2] ?? process.env.SEED_ORG_ID;
  const dedicated = process.argv.includes("--dedicated");
  if (!targetOrgId) {
    throw new Error("Usage: npm run db:seed -- <org_id> [--dedicated]");
  }
  const vars = await loadVars();
  const key = dedicated ? "TENANT_DATABASE_URL_HYPERDRIVE_TENANT_DEMO" : "DATABASE_URL";
  const databaseUrl = vars.get(key);
  if (!databaseUrl) throw new Error(`Missing ${key} in ignored .dev.vars.`);
  await withPgClient(databaseUrl, async (client) => seedOrgFromDemo(client, targetOrgId));
  console.log(`Seeded sample sales data for ${targetOrgId} in ${dedicated ? "dedicated" : "shared"} database.`);
}

main().catch((error) => {
  console.error("Seed failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
