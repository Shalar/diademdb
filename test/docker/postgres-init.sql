-- Runs once on first start of the test Postgres container.
-- `diadem` (from POSTGRES_USER) is a superuser and owns the `diadem` database.

-- A login that can connect but cannot create tables: used by the permissions-check tests.
-- Postgres 15 already revokes CREATE on schema public from PUBLIC; the REVOKE makes it explicit.
CREATE ROLE diadem_readonly LOGIN PASSWORD 'readonly_test_pw';
GRANT CONNECT ON DATABASE diadem TO diadem_readonly;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO diadem_readonly;
