-- Migration 008: the tenant directory (step 7).
-- One row per company that is not on the default shared tier. The router
-- reads it once per request to pick the right database; a company with no
-- row is shared-tier, so this table stays empty for most customers.
--
-- No row-level security: this is routing metadata about the companies
-- themselves, the router reads it BEFORE a tenant is set (FORCE RLS would
-- hide every row at exactly that moment), and only migrations write to it.
-- The connector role gets SELECT only, never INSERT/UPDATE/DELETE.

CREATE TABLE IF NOT EXISTS public.tenants (
  org_id TEXT PRIMARY KEY,
  tier TEXT NOT NULL DEFAULT 'shared'
    CHECK (tier IN ('shared', 'enterprise')),
  database_binding TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.tenants IS
  'Routing directory: which isolation tier each company uses and, for enterprise companies, the Worker binding of its dedicated Hyperdrive config.';

GRANT SELECT ON public.tenants TO stockroom_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.tenants FROM PUBLIC, stockroom_app;
