import fs from "node:fs/promises";
import path from "node:path";
import { forTenant } from "../src/db";
import { vectorLiteral } from "../src/embeddings";
import { replacePolicyDocument, splitNumberedRules } from "../src/retrieval";
import { embedForScript } from "./ai-rest";
import { loadVars } from "./run-migrations";

interface PolicyFixture {
  documents: Array<{ id: string; name: string; content: string }>;
}

async function loadFixture(file: string): Promise<PolicyFixture> {
  const raw = await fs.readFile(path.join(import.meta.dirname, "..", "policies", file), "utf8");
  return JSON.parse(raw) as PolicyFixture;
}

async function embedCompany(
  databaseUrl: string, orgId: string, fixture: PolicyFixture, vars: Map<string, string>,
): Promise<void> {
  const testMode = vars.get("TEST_EMBEDDER") === "1";
  for (const document of fixture.documents) {
    const rules = splitNumberedRules(document.content);
    const embeddings = await embedForScript(rules.map((rule) => rule.content), vars, testMode);
    await replacePolicyDocument(databaseUrl, orgId, document.id, document.name, rules, embeddings);
    console.log(`[${orgId}] ${document.name}: ${rules.length} passages`);
  }

  // Do network work outside the tenant transaction, then write all vectors together.
  const products = await forTenant(databaseUrl, orgId, async (client) => {
    const result = await client.query<{ product_id: string; description: string }>(
      "SELECT product_id, description FROM public.products WHERE org_id = $1 AND description IS NOT NULL ORDER BY product_id",
      [orgId],
    );
    return result.rows;
  });
  if (products.length === 0) {
    throw new Error(`No described products for ${orgId}; seed sample sales data in that database first.`);
  }
  const vectors = await embedForScript(products.map((product) => product.description), vars, testMode);
  await forTenant(databaseUrl, orgId, async (client) => {
    for (let index = 0; index < products.length; index++) {
      await client.query(
        "UPDATE public.products SET description_embedding = $3::vector WHERE org_id = $1 AND product_id = $2",
        [orgId, products[index]!.product_id, vectorLiteral(vectors[index]!)],
      );
    }
  });
  console.log(`[${orgId}] ${products.length} product descriptions embedded`);
}

async function main(): Promise<void> {
  const [sharedOrgId, dedicatedOrgId] = process.argv.slice(2);
  if (!sharedOrgId || !dedicatedOrgId || sharedOrgId === dedicatedOrgId) {
    throw new Error("Usage: npm run embed -- <shared_org_id> <dedicated_org_id>");
  }
  const vars = await loadVars();
  const sharedUrl = vars.get("DATABASE_URL");
  const dedicatedUrl = vars.get("TENANT_DATABASE_URL_HYPERDRIVE_TENANT_DEMO");
  if (!sharedUrl || !dedicatedUrl) throw new Error("Set both Step 08 owner database URLs in ignored .dev.vars.");
  await embedCompany(sharedUrl, sharedOrgId, await loadFixture("shared.json"), vars);
  await embedCompany(dedicatedUrl, dedicatedOrgId, await loadFixture("dedicated.json"), vars);
}

main().catch((error) => {
  console.error("Embedding failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
