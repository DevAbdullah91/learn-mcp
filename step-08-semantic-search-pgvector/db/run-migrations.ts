import fs from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";

/**
 * Load environment variables, falling back to the git-ignored .dev.vars so
 * the migration scripts work from a plain shell.
 */
export async function loadVars(): Promise<Map<string, string>> {
  const vars = new Map<string, string>();
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) vars.set(k, v);
  }

  const devVarsPath = path.join(import.meta.dirname, "..", ".dev.vars");
  try {
    const raw = await fs.readFile(devVarsPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed
        .slice(eq + 1)
        .trim()
        .replace(/^["']|["']$/g, "");
      if (!vars.has(key)) vars.set(key, val);
    }
  } catch {
    // Ignore missing .dev.vars if env vars were provided directly.
  }

  return vars;
}

/**
 * Apply every pending file in db/migrations/ to ONE database, each in its
 * own transaction with a schema_migrations bookkeeping row. Shared by
 * db:migrate (one database) and db:migrate:all (every tenant database), so
 * both run exactly the same numbered migrations.
 */
export async function applyMigrations(
  databaseUrl: string,
  vars: Map<string, string>,
  label: string,
): Promise<void> {
  const migrationsDir = path.join(import.meta.dirname, "migrations");
  const files = (await fs.readdir(migrationsDir))
    .filter((f) => f.endsWith(".sql"))
    .sort();

  const client = new Client({ connectionString: databaseUrl });
  client.on("error", (err) => {
    console.error(`Postgres migration client error (${label}):`, err);
  });

  await client.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    const appliedRows = await client.query<{ filename: string }>(
      "SELECT filename FROM public.schema_migrations;",
    );
    const applied = new Set(appliedRows.rows.map((r) => r.filename));

    for (const file of files) {
      if (applied.has(file)) {
        console.log(`[${label}] skip  ${file} (already applied)`);
        continue;
      }

      let sql = await fs.readFile(path.join(migrationsDir, file), "utf8");
      if (sql.includes("__CONNECTOR_PASSWORD__")) {
        const connectorPw = vars.get("CONNECTOR_PASSWORD");
        if (!connectorPw || connectorPw.length < 16) {
          throw new Error(
            "CONNECTOR_PASSWORD (16+ chars) must be set in environment or .dev.vars to apply 005_connector_role.sql.",
          );
        }
        sql = sql.replaceAll("__CONNECTOR_PASSWORD__", connectorPw.replaceAll("'", "''"));
      }

      console.log(`[${label}] apply ${file}...`);
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO public.schema_migrations (filename) VALUES ($1);", [
          file,
        ]);
        await client.query("COMMIT");
        console.log(`[${label}] done  ${file}`);
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      }
    }
  } finally {
    await client.end().catch(() => {});
  }
}
