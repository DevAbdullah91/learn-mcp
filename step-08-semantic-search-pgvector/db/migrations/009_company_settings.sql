-- Migration 009: Per-company settings (currency, fiscal year start, sales
-- threshold). One row per company, row-level security like every other
-- business table: the connector can only see and write the row for the
-- company set on the transaction by the tenant helper. Settings rows are
-- updated, never deleted, so the connector gets no DELETE right.

CREATE TABLE IF NOT EXISTS public.company_settings (
  org_id text PRIMARY KEY,
  currency text NOT NULL DEFAULT 'USD',
  fiscal_year_start text NOT NULL DEFAULT '01-01',
  sales_threshold numeric(14,2) NOT NULL DEFAULT 0 CHECK (sales_threshold >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.company_settings;
CREATE POLICY tenant_isolation ON public.company_settings
  FOR ALL
  TO PUBLIC
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

GRANT SELECT, INSERT, UPDATE ON public.company_settings TO stockroom_app;
REVOKE TRUNCATE ON public.company_settings FROM PUBLIC, stockroom_app;
