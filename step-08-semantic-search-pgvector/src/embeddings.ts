import type { AppEnv } from "./auth";

export const EMBEDDING_MODEL = "@cf/baai/bge-m3" as const;
export const EMBEDDING_DIMENSIONS = 1024;

const relatedWords: Record<string, string> = {
  discount: "discount", discounts: "discount", reduction: "discount", markdown: "discount",
  return: "return", returns: "return", refund: "return", refunds: "return",
  credit: "credit", invoice: "credit", payment: "credit",
  opened: "opened", open: "opened", unsealed: "opened",
  new: "new", first: "new", existing: "existing", repeat: "existing",
  cold: "cold", chilled: "cold", refrigerated: "cold", vaccines: "cold",
};

function hashWord(word: string): number {
  let hash = 2166136261;
  for (const character of word) {
    hash ^= character.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

// The test embedder gives CI stable semantic fixtures without calling Cloudflare.
export function deterministicEmbedding(text: string): number[] {
  const vector = Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const words = text.toLowerCase().match(/[a-z]+|\d+(?:%|kg|l)?/g) ?? [];
  for (const raw of words) {
    const word = relatedWords[raw] ?? raw;
    vector[hashWord(word) % EMBEDDING_DIMENSIONS]! += 1;
  }
  const norm = Math.hypot(...vector);
  return norm === 0 ? vector : vector.map((value) => value / norm);
}

export function validateEmbeddings(value: unknown, expectedCount: number): number[][] {
  if (typeof value !== "object" || value === null || !("data" in value)) {
    throw new Error("Workers AI returned no embedding data.");
  }
  const data = value.data;
  if (!Array.isArray(data) || data.length !== expectedCount) {
    throw new Error(`Workers AI returned ${Array.isArray(data) ? data.length : "invalid"} vectors; expected ${expectedCount}.`);
  }
  return data.map((item, index) => {
    if (!Array.isArray(item) || item.length !== EMBEDDING_DIMENSIONS ||
      !item.every((number) => typeof number === "number" && Number.isFinite(number))) {
      throw new Error(`Embedding ${index} must contain ${EMBEDDING_DIMENSIONS} finite numbers.`);
    }
    return item as number[];
  });
}

export async function embedTexts(env: AppEnv, texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  if (env.TEST_EMBEDDER === "1") return texts.map(deterministicEmbedding);
  const response: unknown = await env.AI.run(EMBEDDING_MODEL, { text: texts });
  return validateEmbeddings(response, texts.length);
}

export function vectorLiteral(vector: number[]): string {
  if (vector.length !== EMBEDDING_DIMENSIONS || vector.some((value) => !Number.isFinite(value))) {
    throw new Error(`Expected a ${EMBEDDING_DIMENSIONS}-dimension embedding.`);
  }
  return `[${vector.join(",")}]`;
}
