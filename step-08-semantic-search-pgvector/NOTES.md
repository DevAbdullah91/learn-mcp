Live MCP URL: https://learn-mcp-step-08.mcp-step01.workers.dev/mcp

# Step 08 — Retrieval notes

## Design

A document is split into numbered rules. Each rule is one passage with its document name and original line number. Workers AI embeds the stored rule and the question with the same `@cf/baai/bge-m3` model: vectors from different models cannot be compared meaningfully. The model returns 1,024 numbers, so both code and `vector(1024)` enforce that size. pgvector's `<=>` orders passages by cosine distance, and the tool converts that to a similarity score. A result below the selected threshold is discarded; when no result remains, the tool tells the client to abstain.

Policy passages, policy documents, and product descriptions stay in Neon. They have an `org_id` in every key or filter. The two new policy tables have forced row-level security with the same tenant setting as Step 07's business tables. The request gets its company from the verified token, and the tenant router sends enterprise requests to their dedicated database. Tool inputs cannot choose a company.

## Retrieval checks

- Offline deterministic embedder: 10/10 expected document-and-line results found in the top three; 2/2 correct abstentions. Its threshold is **0.25**. This is a test-only vector space and therefore needs its own calibration.
- Real bge-m3 evaluation: **10/10** expected document-and-line results found in the top three; **2/2** correct abstentions at threshold **0.52**. The off-topic question's highest similarity was **0.384**, below that threshold. This was run with the real Workers AI model, not the test embedder.
- Stored-vector check: `npm run embed -- org_demo org_step08_dedicated_demo` stored six policy passages and eight product embeddings for each demo company. `npm run verify:retrieval` followed the tenant router and passed in both databases: shared cited the 15% rule, dedicated cited the 8% rule, both abstained off-topic, and both found `PROD-08` for cold delivery.
- Cross-company search test: `test/retrieval.test.ts` writes different rules for two companies in the shared database and checks that each search returns only its own passage. It passes against Step 08's new database.
- Full Workers-runtime suite: **22/22 passed** after real embedding and the three-product-code test were added.
- CI: `.github/workflows/step-08-retrieval.yml` runs typecheck and the 12-question offline eval without a Neon or Cloudflare login.
- Live client checks: `claude.png` and `chatgpt.png` show both clients citing `discounts.md:1` for the new-customer discount and abstaining on the employee-parking question. Additional connection and document-write screenshots are in `screenshots/`.
- Real-company tenant-router check: Claude's `org_5154de6223e2` is shared; ChatGPT's `org_799d182c1255` is enterprise in `tenant_demo`. Both IDs were checked in the Step 08 auth database. Each has six real policy passage embeddings and eight embedded sample products. `npm run verify:retrieval -- org_5154de6223e2 org_799d182c1255` passed for both: `discounts.md:1` cited, off-topic abstention, and `PROD-08` found. The shared rule is 15%; the dedicated rule is 8%.
- Live two-company check: `screenshots/claude-step08-shared-policy-product.png` shows Claude citing the shared company's 15% rule in `discounts.md:1` and finding `PROD-08`. `screenshots/chatgpt-step08-dedicated-policy-product.png` shows ChatGPT citing the dedicated company's 8% rule at the same document and line and finding `PROD-08`. Earlier `claude.png` and `chatgpt.png` show the abstention check in both clients.
- Search by words for product codes: `PROD-01`, `PROD-04`, and `PROD-08` all resolve exactly (3/3) through the code path in `find_products`. Natural-language descriptions still use vector search. This small comparison justified adding the exact-code path.

## Index and cost

Migration 011 adds HNSW cosine indexes. `npm run db:explain -- org_explain_step08` inserted six temporary passages, ran `EXPLAIN (ANALYZE, BUFFERS)`, then rolled the transaction back. The planner used `policy_passages_org_id_idx` for a bitmap index scan, followed by a sort on cosine distance; it did **not** use the HNSW index. Execution took about **0.19 ms** on this tiny sample. HNSW becomes useful when there are enough vectors that sorting exact tenant matches costs more than approximate nearest-neighbour search.

A `vector(1024)` uses `4 × 1024 + 8 = 4,104` bytes, so 1,000 passage vectors use about **4.1 MB** before row, text, and index overhead ([pgvector storage formula](https://github.com/pgvector/pgvector#vector)). At an assumed 50 input tokens per passage, 1,000 embeddings use about 50,000 tokens. At Cloudflare's listed **$0.012 per million bge-m3 input tokens**, that is roughly **$0.0006** before its daily free allowance; actual usage depends on passage length ([Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/)).

## Deployment and remaining checks

1. **Done:** Created Neon branch `step-08` under `step-07`. The new branch started with migrations 001–004 and no `tenant_demo`, although the Step 07 database currently has 001–009 and `tenant_demo`. Migrations 005–011 were applied to the shared database; `tenant_demo` was created and migrated through 011 separately. The schema now converges, but the branch-point mismatch should be disclosed during review.
2. **Done:** Created separate Step 08 D1, KV, and two Hyperdrive configs; the latter have query caching disabled. Their IDs are in `wrangler.jsonc`. Owner and connector URLs are in ignored `.dev.vars`, never in source.
3. **Done:** A Workers AI REST token and account ID were stored in ignored `.dev.vars` under `WORKERS_AI_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. The token was pasted into chat, so rotate it before final submission and update the local file; never commit it or name it `CLOUDFLARE_API_TOKEN`.
4. **Done:** Seeded the dedicated demo company, registered its enterprise route, loaded real embeddings into both databases, ran the real eval and EXPLAIN, and verified the stored searches. The full test suite and typecheck pass. When a real Step 08 user signs in, seed and embed that user's company ID too; the demo IDs are not OAuth companies.
5. **Done:** Deployed `learn-mcp-step-08` with its own D1, KV, Hyperdrive, and AI bindings and uploaded its production `BETTER_AUTH_SECRET`. The live sign-in page and OAuth metadata return HTTP 200; `/mcp` returns HTTP 401 with OAuth resource metadata to an unsigned request, as expected.
6. **Done:** Tested a cited policy answer and an abstention in Claude and ChatGPT; saved the required screenshots. Claude's company ID was absent from the tool's plain-text response, so `list_my_companies` now includes it there as well as in structured content.
7. **Done:** Seeded and embedded the two real Step 08 companies and routed the ChatGPT company to its dedicated database. The local tenant-router verification passed for both.
8. **Done:** Live Claude and ChatGPT checks showed the separate 15% and 8% company rules with citations, and both found the cold-delivery product `PROD-08`. Saved both screenshots.

Practice: _Answer the ten questions yourself before opening the README answer key._

Reflection:
1. What I learned: I learned how to use embeddings and pgvector to find policy rules by meaning, cite the source, and say when the policies do not answer a question.
2. What was hard and how I got past it: Keeping two companies' results separate was hard. I checked the database routing, ran the retrieval tests, and confirmed that Claude got the 15% rule while ChatGPT got the 8% rule.
3. What I will learn next on my own: I want to learn when a vector index helps on larger datasets and how to combine keyword search with search by meaning.
