import fs from "node:fs";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/**
 * HYPERDRIVE bindings need local connection strings when tests run outside
 * production. Take them from the git-ignored .dev.vars (the same values
 * wrangler dev uses) so the tests reach Neon through each binding as the
 * connector role, exactly like the deployed Worker does. Every binding gets
 * its own CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<NAME> entry, so
 * the shared config and each dedicated tenant config are all covered.
 */
function readDevVars(): Map<string, string> {
  const vars = new Map<string, string>();
  try {
    const raw = fs.readFileSync(path.join(import.meta.dirname, ".dev.vars"), "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const match = line.match(/^([A-Z_]+)=(.*)$/);
      if (match?.[1]) vars.set(match[1], match[2]?.trim() ?? "");
    }
  } catch {
    // No .dev.vars: fall back to whatever the environment already has.
  }
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !vars.has(k)) vars.set(k, v);
  }
  return vars;
}

const devVars = readDevVars();
for (const [name, value] of devVars) {
  if (name.startsWith("CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_")) {
    process.env[name] = value;
  }
}

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        remoteBindings: false,
        miniflare: {
          // The pinned workerd binary supports Dec 04; deployment stays on Dec 05.
          compatibilityDate: "2026-12-04",
          bindings: {
            BETTER_AUTH_SECRET: "test-secret-for-vitest-only-at-least-32-chars",
            TEST_EMBEDDER: "1",
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
  };
});
