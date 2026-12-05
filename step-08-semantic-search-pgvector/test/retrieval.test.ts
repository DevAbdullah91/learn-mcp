import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppEnv } from "../src/auth";
import { forTenant } from "../src/db";
import { deterministicEmbedding } from "../src/embeddings";
import { findProducts, replacePolicyDocument, searchSalesPolicy, splitNumberedRules } from "../src/retrieval";
import type { TenantContext } from "../src/tenant";

describe("policy retrieval tenant isolation", () => {
  const appEnv = env as unknown as AppEnv;
  const databaseUrl = appEnv.HYPERDRIVE.connectionString;
  const firstOrg = `org_retrieval_a_${crypto.randomUUID()}`;
  const secondOrg = `org_retrieval_b_${crypto.randomUUID()}`;
  const context = (orgId: string): TenantContext => ({
    orgId, orgName: orgId, userId: "test-user", role: "admin", tier: "shared",
  });

  beforeAll(async () => {
    const first = splitNumberedRules("1. New customers can receive a 15% first order discount.");
    const second = splitNumberedRules("1. New customers can receive an 8% first order discount.");
    await replacePolicyDocument(databaseUrl, firstOrg, "discounts", "first-policy.md", first,
      first.map((rule) => deterministicEmbedding(rule.content)));
    await replacePolicyDocument(databaseUrl, secondOrg, "discounts", "second-policy.md", second,
      second.map((rule) => deterministicEmbedding(rule.content)));
  }, 60_000);

  afterAll(async () => {
    for (const orgId of [firstOrg, secondOrg]) {
      await forTenant(databaseUrl, orgId, async (client) => {
        await client.query("DELETE FROM public.policy_documents WHERE org_id = $1", [orgId]);
      });
    }
  });

  it("returns each company's rule and never another company's passage", async () => {
    const question = "What discount can new customers receive on a first order?";
    const first = await searchSalesPolicy(appEnv, databaseUrl, context(firstOrg), question);
    const second = await searchSalesPolicy(appEnv, databaseUrl, context(secondOrg), question);
    expect(first.abstained).toBe(false);
    expect(second.abstained).toBe(false);
    expect(first.passages.map((passage) => passage.document)).toEqual(["first-policy.md"]);
    expect(second.passages.map((passage) => passage.document)).toEqual(["second-policy.md"]);
    expect(first.passages[0]?.content).toContain("15%");
    expect(second.passages[0]?.content).toContain("8%");
  }, 60_000);

  it("abstains on a question absent from both policies", async () => {
    const result = await searchSalesPolicy(appEnv, databaseUrl, context(firstOrg), "How do I reset a Wi-Fi router password?");
    expect(result).toMatchObject({ abstained: true, passages: [] });
  });

  it("finds three product codes exactly, including the cold-storage product", async () => {
    for (const code of ["PROD-01", "PROD-04", "PROD-08"]) {
      const result = await findProducts(appEnv, databaseUrl, context("org_demo"), `Please find ${code}`);
      expect(result.matches.map((product) => product.productId)).toEqual([code]);
      expect(result.message).toContain("Exact product code");
    }
  }, 60_000);
});
