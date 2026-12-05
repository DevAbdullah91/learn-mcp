import { applyMigrations, loadVars } from "./run-migrations";

async function main() {
  const vars = await loadVars();
  const databaseUrl = vars.get("DIRECT_DATABASE_URL") ?? vars.get("DATABASE_URL");
  if (!databaseUrl) {
    throw new Error("Missing DATABASE_URL (or DIRECT_DATABASE_URL) in environment or .dev.vars.");
  }
  await applyMigrations(databaseUrl, vars, "shared");
}

main().catch((err) => {
  console.error("Migration failed:", err);
  process.exitCode = 1;
});
