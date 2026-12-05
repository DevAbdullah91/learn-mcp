import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { withPgClient } from "../src/db";
import { deterministicEmbedding, vectorLiteral } from "../src/embeddings";
import { splitNumberedRules } from "../src/retrieval";
import { loadVars } from "./run-migrations";

async function main(): Promise<void> {
  const orgId = process.argv[2];
  if (!orgId) throw new Error("Usage: npm run db:explain -- <org_id> [--dedicated]");
  const vars = await loadVars();
  const dedicated = process.argv.includes("--dedicated");
  const key = dedicated ? "TENANT_DATABASE_URL_HYPERDRIVE_TENANT_DEMO" : "DATABASE_URL";
  const url = vars.get(key);
  if (!url) throw new Error(`Missing ${key} in ignored .dev.vars.`);
  const fixture = JSON.parse(await fs.readFile(path.join(import.meta.dirname, "..", "policies", "shared.json"), "utf8")) as {
    documents: Array<{ content: string }>;
  };
  const rules = fixture.documents.flatMap((document) => splitNumberedRules(document.content));
  const documentId = `explain_${randomUUID()}`;
  const queryVector = vectorLiteral(deterministicEmbedding("discount on first order"));

  await withPgClient(url, async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      await client.query(
        "INSERT INTO public.policy_documents (org_id, document_id, name) VALUES ($1, $2, 'explain-only.md')",
        [orgId, documentId],
      );
      for (let index = 0; index < rules.length; index++) {
        const rule = rules[index]!;
        await client.query(
          `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
           VALUES ($1, $2, $3, $4, $5::vector)`,
          [orgId, documentId, index + 1, rule.content, vectorLiteral(deterministicEmbedding(rule.content))],
        );
      }
      const plan = await client.query<{ "QUERY PLAN": string }>(
        `EXPLAIN (ANALYZE, BUFFERS)
         SELECT document_id, line FROM public.policy_passages
         WHERE org_id = $1
         ORDER BY embedding <=> $2::vector LIMIT 3`,
        [orgId, queryVector],
      );
      // EXPLAIN expands the 1,024-number query vector in Sort Key; hide that noise.
      console.log(plan.rows.map((row) => row["QUERY PLAN"])
        .filter((line) => !line.includes("Sort Key:"))
        .join("\n"));
    } finally {
      // The demonstration rows and vectors never persist in the company database.
      await client.query("ROLLBACK");
    }
  });
}

main().catch((error) => {
  console.error("EXPLAIN failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
