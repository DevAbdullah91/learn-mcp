import fs from "node:fs";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/**
 * The HYPERDRIVE binding needs a local connection string when tests run
 * outside production. Take it from the git-ignored .dev.vars (the same value
 * wrangler dev uses) so the tests reach Neon through the binding as the
 * connector role, exactly like the deployed Worker does.
 */
function readDevVar(name: string): string | undefined {
  try {
    const raw = fs.readFileSync(path.join(import.meta.dirname, ".dev.vars"), "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const match = line.match(/^([A-Z_]+)=(.*)$/);
      if (match?.[1] === name) return match[2]?.trim();
    }
  } catch {
    // No .dev.vars: fall back to whatever the environment already has.
  }
  return process.env[name];
}

const hyperdriveLocal = readDevVar("CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE");
if (hyperdriveLocal) {
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = hyperdriveLocal;
}

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            BETTER_AUTH_SECRET: "test-secret-for-vitest-only-at-least-32-chars",
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
  };
});
