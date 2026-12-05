-- The planner can still prefer an exact sequential scan for a small company.
CREATE INDEX IF NOT EXISTS policy_passages_org_id_idx
  ON public.policy_passages (org_id);
CREATE INDEX IF NOT EXISTS policy_passages_embedding_hnsw_idx
  ON public.policy_passages USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS products_description_embedding_hnsw_idx
  ON public.products USING hnsw (description_embedding vector_cosine_ops)
  WHERE description_embedding IS NOT NULL;
