-- Migration 007: Give the connector role read-only access to the staging spreadsheet.
-- compare_designs and describe_schema read staging.flat_sales, and the Worker
-- connects as stockroom_app (the owner role has BYPASSRLS, so it would skip
-- every policy). Read-only: no INSERT, UPDATE or DELETE on staging.

GRANT USAGE ON SCHEMA staging TO stockroom_app;
GRANT SELECT ON staging.flat_sales TO stockroom_app;
