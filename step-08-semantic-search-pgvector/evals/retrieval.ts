import fs from "node:fs/promises";
import path from "node:path";
import { embedForScript } from "../db/ai-rest";
import { loadVars } from "../db/run-migrations";
import { POLICY_SIMILARITY_THRESHOLD, TEST_POLICY_SIMILARITY_THRESHOLD, splitNumberedRules } from "../src/retrieval";

interface Question {
  company: "shared" | "dedicated";
  question: string;
  document?: string;
  line?: number;
  abstain?: boolean;
}

interface PolicyFixture {
  documents: Array<{ id: string; content: string }>;
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let aa = 0;
  let bb = 0;
  for (let index = 0; index < a.length; index++) {
    dot += a[index]! * b[index]!;
    aa += a[index]! ** 2;
    bb += b[index]! ** 2;
  }
  return aa === 0 || bb === 0 ? 0 : dot / Math.sqrt(aa * bb);
}

async function loadJson<T>(file: string): Promise<T> {
  return JSON.parse(await fs.readFile(path.join(import.meta.dirname, "..", file), "utf8")) as T;
}

async function main(): Promise<void> {
  const testMode = process.argv.includes("--test");
  const threshold = testMode ? TEST_POLICY_SIMILARITY_THRESHOLD : POLICY_SIMILARITY_THRESHOLD;
  const vars = await loadVars();
  const questions = await loadJson<Question[]>("evals/retrieval.json");
  let found = 0;
  let answerable = 0;
  let correctAbstentions = 0;
  let abstentionCases = 0;

  for (const company of ["shared", "dedicated"] as const) {
    const fixture = await loadJson<PolicyFixture>(`policies/${company}.json`);
    const passages = fixture.documents.flatMap((document) =>
      splitNumberedRules(document.content).map((rule) => ({ document: document.id, ...rule })),
    );
    const companyQuestions = questions.filter((question) => question.company === company);
    const vectors = await embedForScript(
      [...passages.map((passage) => passage.content), ...companyQuestions.map((question) => question.question)],
      vars, testMode,
    );
    const passageVectors = vectors.slice(0, passages.length);
    const questionVectors = vectors.slice(passages.length);
    for (let index = 0; index < companyQuestions.length; index++) {
      const question = companyQuestions[index]!;
      const ranked = passages.map((passage, passageIndex) => ({
        ...passage, similarity: cosine(questionVectors[index]!, passageVectors[passageIndex]!),
      })).sort((left, right) => right.similarity - left.similarity).slice(0, 3);
      const accepted = ranked.filter((passage) => passage.similarity >= threshold);
      if (question.abstain) {
        abstentionCases++;
        if (accepted.length === 0) correctAbstentions++;
      } else {
        answerable++;
        if (accepted.some((passage) => passage.document === question.document && passage.line === question.line)) found++;
      }
      console.log(`${company}: ${question.question} -> ${accepted.map((passage) => `${passage.document}:${passage.line} ${passage.similarity.toFixed(3)}`).join(", ") || "ABSTAIN"} (top ${ranked[0]?.similarity.toFixed(3) ?? "none"})`);
    }
  }
  console.log(`Found in top three: ${found}/${answerable}; correct abstentions: ${correctAbstentions}/${abstentionCases}; threshold: ${threshold}${testMode ? " (test embedder)" : " (bge-m3)"}`);
  if (found !== answerable || correctAbstentions !== abstentionCases) process.exitCode = 1;
}

main().catch((error) => {
  console.error("Retrieval eval failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
