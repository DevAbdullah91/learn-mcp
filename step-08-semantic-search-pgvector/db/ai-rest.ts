import { deterministicEmbedding, EMBEDDING_MODEL, validateEmbeddings } from "../src/embeddings";

export async function embedForScript(texts: string[], vars: Map<string, string>, testMode = false): Promise<number[][]> {
  if (testMode) return texts.map(deterministicEmbedding);
  const accountId = vars.get("CLOUDFLARE_ACCOUNT_ID");
  const token = vars.get("WORKERS_AI_API_TOKEN");
  if (!accountId || !token) {
    throw new Error("Set CLOUDFLARE_ACCOUNT_ID and WORKERS_AI_API_TOKEN in ignored .dev.vars.");
  }
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${EMBEDDING_MODEL}`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ text: texts }),
    },
  );
  if (!response.ok) throw new Error(`Workers AI embedding request failed with HTTP ${response.status}.`);
  const body: unknown = await response.json();
  if (typeof body !== "object" || body === null || !("result" in body)) {
    throw new Error("Workers AI returned no result.");
  }
  return validateEmbeddings(body.result, texts.length);
}
