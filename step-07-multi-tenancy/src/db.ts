import { Client } from "pg";

/**
 * Run a callback with a short-lived node-postgres Client.
 * Attaches an error listener to every Client so dropped connections are
 * logged instead of crashing the Worker request as an unhandled error.
 */
export async function withPgClient<T>(
  connectionString: string,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ connectionString });
  client.on("error", (err) => {
    console.error("Postgres client error:", err);
  });

  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch((err) => {
      console.error("Error closing Postgres client:", err);
    });
  }
}

/**
 * Execute all database queries for a single MCP tool call inside a transaction
 * that sets `app.tenant_id` locally (`is_local = true`). When the transaction
 * commits or rolls back, the setting resets automatically so a pooled Hyperdrive
 * connection can never leak a previous caller's company.
 */
export async function forTenant<T>(
  connectionString: string,
  orgId: string,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  if (!orgId) {
    throw new Error("Missing tenant orgId");
  }

  return withPgClient(connectionString, async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true);", [orgId]);
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
  });
}
