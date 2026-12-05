-- Migration 005: Create a least-privilege connector role in SQL with NOBYPASSRLS.
-- Never create this role in the Neon console/API (console roles join neon_superuser and get BYPASSRLS).
-- db/migrate.ts substitutes __CONNECTOR_PASSWORD__ from CONNECTOR_PASSWORD in memory before executing.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app WITH
      LOGIN
      PASSWORD '__CONNECTOR_PASSWORD__'
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOINHERIT
      NOREPLICATION
      NOBYPASSRLS;
  ELSE
    ALTER ROLE stockroom_app WITH
      LOGIN
      PASSWORD '__CONNECTOR_PASSWORD__'
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOINHERIT
      NOREPLICATION
      NOBYPASSRLS;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items
TO stockroom_app;

-- Close RLS gaps (lesson 19.10): neither role may TRUNCATE (RLS does not apply to TRUNCATE),
-- and the connector role has no DDL rights and cannot touch staging or schema_migrations.
REVOKE TRUNCATE ON
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items
FROM PUBLIC, stockroom_app;

REVOKE CREATE ON SCHEMA public FROM PUBLIC, stockroom_app;
REVOKE ALL ON public.schema_migrations FROM PUBLIC, stockroom_app;
REVOKE ALL ON SCHEMA staging FROM PUBLIC, stockroom_app;
