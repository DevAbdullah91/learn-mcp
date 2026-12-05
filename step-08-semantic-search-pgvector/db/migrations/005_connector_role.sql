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
    -- The role already exists: roles are shared across every database in the
    -- cluster, so a second database (a dedicated tenant database) reaches this
    -- branch. Refresh the password only. PostgreSQL requires the SUPERUSER
    -- attribute to even mention SUPERUSER, CREATEROLE or BYPASSRLS in an
    -- ALTER ROLE, and this migration runs as the database owner, not a
    -- superuser — the CREATE branch above already set every attribute.
    ALTER ROLE stockroom_app WITH
      LOGIN
      PASSWORD '__CONNECTOR_PASSWORD__';
    -- Fail loudly if a pre-existing role (for example one made in the Neon
    -- console, which joins neon_superuser) carries attributes the connector
    -- must never have, instead of silently running with them.
    IF EXISTS (
      SELECT 1 FROM pg_roles
      WHERE rolname = 'stockroom_app'
        AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication OR rolinherit)
    ) THEN
      RAISE EXCEPTION 'stockroom_app exists with unsafe attributes; drop the role and rerun this migration';
    END IF;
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
