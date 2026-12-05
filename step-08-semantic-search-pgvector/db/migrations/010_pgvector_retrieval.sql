-- Keep policy text and vectors beside business rows so the same tenant policy applies.
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS public.policy_documents (
  org_id text NOT NULL,
  document_id text NOT NULL,
  name text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE IF NOT EXISTS public.policy_passages (
  org_id text NOT NULL,
  document_id text NOT NULL,
  line integer NOT NULL CHECK (line > 0),
  content text NOT NULL CHECK (length(content) BETWEEN 1 AND 2000),
  embedding vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id)
    REFERENCES public.policy_documents (org_id, document_id) ON DELETE CASCADE
);

ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.policy_documents
  FOR ALL TO PUBLIC
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE public.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.policy_passages
  FOR ALL TO PUBLIC
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE public.products ADD COLUMN IF NOT EXISTS description text;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

-- FORCE RLS also applies to the migration owner, so update each seeded company
-- with its own transaction-local tenant setting.
DO $$
DECLARE company_id text;
BEGIN
  FOR company_id IN SELECT DISTINCT org_id FROM staging.flat_sales LOOP
    PERFORM set_config('app.tenant_id', company_id, true);
    UPDATE public.products
    SET description = CASE product_id
      WHEN 'PROD-01' THEN 'A 25 kilogram bag of basmati rice for food service and grocery shelves.'
      WHEN 'PROD-02' THEN 'A five litre container of cooking oil for restaurant kitchens.'
      WHEN 'PROD-03' THEN 'A one kilogram tin of green tea for cafes and retail shops.'
      WHEN 'PROD-04' THEN 'A 50 kilogram bag of wheat flour for bakeries and bulk cooking.'
      WHEN 'PROD-05' THEN 'A five kilogram pack of red chili powder for commercial kitchens.'
      WHEN 'PROD-06' THEN 'A five kilogram pack of black tea for restaurants and tea shops.'
      WHEN 'PROD-07' THEN 'A 50 kilogram sack of sugar for bakeries and food service.'
      ELSE description
    END
    WHERE org_id = company_id AND product_id IN
      ('PROD-01', 'PROD-02', 'PROD-03', 'PROD-04', 'PROD-05', 'PROD-06', 'PROD-07');

    INSERT INTO public.categories (org_id, category_id, name)
    VALUES (company_id, 'CAT-EQUIP', 'Equipment')
    ON CONFLICT (org_id, category_id) DO NOTHING;
    INSERT INTO public.products
      (org_id, product_id, category_id, name, catalog_price, description)
    VALUES
      (company_id, 'PROD-08', 'CAT-EQUIP', 'Portable Cold Box', 85.00,
       'An insulated portable cold box keeps vaccines and other temperature-sensitive goods chilled during delivery.')
    ON CONFLICT (org_id, product_id) DO UPDATE
      SET description = EXCLUDED.description;
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.policy_documents TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.policy_passages TO stockroom_app;
GRANT SELECT, UPDATE (description, description_embedding) ON public.products TO stockroom_app;
REVOKE TRUNCATE ON public.policy_documents, public.policy_passages FROM PUBLIC, stockroom_app;
