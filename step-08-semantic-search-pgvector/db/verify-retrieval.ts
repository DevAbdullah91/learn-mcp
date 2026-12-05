import type { AppEnv } from "../src/auth";
import { findProducts, searchSalesPolicy } from "../src/retrieval";
import { resolveTenantRoute } from "../src/tenant-router";
import type { TenantContext } from "../src/tenant";
import { embedForScript } from "./ai-rest";
import { loadVars } from "./run-migrations";

async function main(): Promise<void> {
  const [sharedOrgId = "org_demo", dedicatedOrgId = "org_step08_dedicated_demo"] = process.argv.slice(2);
  if (sharedOrgId === dedicatedOrgId) throw new Error("Use two different company IDs.");
  const vars = await loadVars();
  const sharedUrl = vars.get("CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE");
  const dedicatedUrl = vars.get("CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_TENANT_DEMO");
  if (!sharedUrl || !dedicatedUrl) throw new Error("Missing Step 08 connector URLs in ignored .dev.vars.");

  // A local script adapter calls the same REST model as the Worker's AI binding.
  const env = {
    HYPERDRIVE: { connectionString: sharedUrl },
    HYPERDRIVE_TENANT_DEMO: { connectionString: dedicatedUrl },
    AI: {
      run: async (_model: string, input: { text: string[] }) => ({
        data: await embedForScript(input.text, vars),
      }),
    },
  } as unknown as AppEnv;

  const checks = [
    { orgId: sharedOrgId, expectedDiscount: "15%", tier: "shared" as const },
    { orgId: dedicatedOrgId, expectedDiscount: "8%", tier: "enterprise" as const },
  ];
  for (const check of checks) {
    const route = await resolveTenantRoute(env, check.orgId);
    if (route.tier !== check.tier) throw new Error(`${check.orgId}: wrong database tier.`);
    const tenant: TenantContext = {
      orgId: check.orgId, orgName: check.orgId,
      userId: "verification-script", role: "admin", tier: route.tier,
    };
    const answer = await searchSalesPolicy(env, route.databaseUrl, tenant,
      "What is the biggest discount for a new customer's first order?");
    if (answer.abstained || !answer.passages[0]?.content.includes(check.expectedDiscount)) {
      throw new Error(`${check.orgId}: missing expected discount citation.`);
    }
    const offTopic = await searchSalesPolicy(env, route.databaseUrl, tenant,
      "How do I reset the Wi-Fi router password?");
    if (!offTopic.abstained || offTopic.passages.length) {
      throw new Error(`${check.orgId}: off-topic question did not abstain.`);
    }
    const products = await findProducts(env, route.databaseUrl, tenant,
      "Something for keeping vaccines cold during delivery");
    if (products.matches[0]?.productId !== "PROD-08") {
      throw new Error(`${check.orgId}: cold-storage product was not found.`);
    }
    console.log(`${check.orgId}: ${route.tier}, cited ${answer.passages[0].document}:${answer.passages[0].line}, abstained off-topic, found PROD-08`);
  }
}

main().catch((error) => {
  console.error("Stored retrieval verification failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
