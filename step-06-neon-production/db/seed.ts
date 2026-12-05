import fs from "node:fs/promises";
import path from "node:path";
import { withPgClient } from "../src/db";
import { seedOrgFromDemo } from "../src/seed-org";

async function loadDatabaseUrl(): Promise<string> {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const devVarsPath = path.join(import.meta.dirname, "..", ".dev.vars");
  const raw = await fs.readFile(devVarsPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    if (trimmed.slice(0, eq).trim() === "DATABASE_URL") {
      return trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    }
  }
  throw new Error("Missing DATABASE_URL in environment or .dev.vars.");
}

async function main() {
  const targetOrgId = process.argv[2] ?? process.env.SEED_ORG_ID;
  if (!targetOrgId) {
    console.error("Usage: npm run db:seed -- <org_id>");
    process.exitCode = 1;
    return;
  }

  const databaseUrl = await loadDatabaseUrl();
  await withPgClient(databaseUrl, async (client) => {
    await seedOrgFromDemo(client, targetOrgId);
    console.log(`Seeded sample sales data into org_id="${targetOrgId}" from org_demo.`);
  });
}

main().catch((err) => {
  console.error("Seed failed:", err);
  process.exitCode = 1;
});
