import { forTenant } from "./db";
import { embedTexts, vectorLiteral } from "./embeddings";
import type { AppEnv } from "./auth";
import type { TenantContext } from "./tenant";

export const POLICY_SIMILARITY_THRESHOLD = 0.52;
export const TEST_POLICY_SIMILARITY_THRESHOLD = 0.25;
export const PRODUCT_SIMILARITY_THRESHOLD = 0.4;

export interface PolicyPassage {
  documentId: string;
  document: string;
  line: number;
  content: string;
  similarity: number;
}

export interface ProductMatch {
  productId: string;
  name: string;
  description: string;
  similarity: number;
}

export function splitNumberedRules(content: string): Array<{ line: number; content: string }> {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  if (content.length > 12000 || lines.length > 60) {
    throw new Error("Document is too large: use at most 12,000 characters and 60 lines.");
  }
  const rules = lines.flatMap((raw, index) => {
    if (!raw.trim()) return [];
    const match = raw.match(/^\s*\d+[.)]\s+(.+)$/);
    if (!match?.[1] || match[1].length > 2000) {
      throw new Error(`Line ${index + 1} must be one numbered rule of at most 2,000 characters.`);
    }
    return [{ line: index + 1, content: match[1].trim() }];
  });
  if (rules.length === 0) throw new Error("Document needs at least one numbered rule.");
  return rules;
}

export async function searchSalesPolicy(
  env: AppEnv, databaseUrl: string, tenant: TenantContext, question: string,
): Promise<{ abstained: boolean; message: string; passages: PolicyPassage[] }> {
  const [embedding] = await embedTexts(env, [question]);
  const matches = await forTenant(databaseUrl, tenant.orgId, async (client) => {
    const result = await client.query<PolicyPassage>(
      `SELECT p.document_id AS "documentId", d.name AS document,
              p.line, p.content,
              (1 - (p.embedding <=> $2::vector))::float8 AS similarity
       FROM public.policy_passages p
       JOIN public.policy_documents d
         ON d.org_id = p.org_id AND d.document_id = p.document_id
       WHERE p.org_id = $1
       ORDER BY p.embedding <=> $2::vector
       LIMIT 3`,
      [tenant.orgId, vectorLiteral(embedding!)],
    );
    return result.rows;
  });
  const threshold = env.TEST_EMBEDDER === "1" ? TEST_POLICY_SIMILARITY_THRESHOLD : POLICY_SIMILARITY_THRESHOLD;
  const passages = matches.filter((match) => match.similarity >= threshold);
  return passages.length === 0
    ? { abstained: true, message: "The company's policies do not cover this question. Say that plainly and ask a company admin; do not guess.", passages: [] }
    : { abstained: false, message: "Answer only from these passages and cite each used document and line.", passages };
}

export async function findProducts(
  env: AppEnv, databaseUrl: string, tenant: TenantContext, question: string,
): Promise<{ matches: ProductMatch[]; message: string }> {
  const code = question.match(/\bPROD-\d+\b/i)?.[0]?.toUpperCase();
  if (code) {
    const matches = await forTenant(databaseUrl, tenant.orgId, async (client) => {
      const result = await client.query<{ productId: string; name: string; description: string }>(
        `SELECT product_id AS "productId", name, description
         FROM public.products WHERE org_id = $1 AND product_id = $2 AND description IS NOT NULL`,
        [tenant.orgId, code],
      );
      return result.rows.map((row) => ({ ...row, similarity: 1 }));
    });
    return {
      matches,
      message: matches.length ? "Exact product code match; cite this product ID." : "No company product has that code.",
    };
  }
  const [embedding] = await embedTexts(env, [question]);
  const matches = await forTenant(databaseUrl, tenant.orgId, async (client) => {
    const result = await client.query<ProductMatch>(
      `SELECT product_id AS "productId", name, description,
              (1 - (description_embedding <=> $2::vector))::float8 AS similarity
       FROM public.products
       WHERE org_id = $1 AND description_embedding IS NOT NULL
       ORDER BY description_embedding <=> $2::vector
       LIMIT 3`,
      [tenant.orgId, vectorLiteral(embedding!)],
    );
    return result.rows;
  });
  const accepted = matches.filter((match) => match.similarity >= PRODUCT_SIMILARITY_THRESHOLD);
  return {
    matches: accepted,
    message: accepted.length > 0
      ? "Describe these products using their catalog descriptions and cite product IDs."
      : "No company product closely matches that description. Do not invent a product.",
  };
}

export async function replacePolicyDocument(
  databaseUrl: string, orgId: string, documentId: string, name: string,
  rules: Array<{ line: number; content: string }>, embeddings: number[][],
): Promise<void> {
  if (rules.length !== embeddings.length) throw new Error("Each policy rule needs one embedding.");
  await forTenant(databaseUrl, orgId, async (client) => {
    await client.query(
      `INSERT INTO public.policy_documents (org_id, document_id, name)
       VALUES ($1, $2, $3)
       ON CONFLICT (org_id, document_id) DO UPDATE
       SET name = EXCLUDED.name, updated_at = now()`,
      [orgId, documentId, name],
    );
    await client.query(
      "DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2",
      [orgId, documentId],
    );
    for (let index = 0; index < rules.length; index++) {
      const rule = rules[index]!;
      await client.query(
        `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
         VALUES ($1, $2, $3, $4, $5::vector)`,
        [orgId, documentId, rule.line, rule.content, vectorLiteral(embeddings[index]!)],
      );
    }
  });
}
