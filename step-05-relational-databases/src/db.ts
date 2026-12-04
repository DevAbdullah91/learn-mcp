import { Client } from "pg";

/**
 * Run a callback with a short-lived node-postgres Client.
 * Attaches an error listener to every Client so dropped connections are
 * logged instead of crashing the Worker request as an unhandled error.
 */
export async function withPgClient<T>(
  databaseUrl: string,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ connectionString: databaseUrl });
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
