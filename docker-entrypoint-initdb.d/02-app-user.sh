#!/bin/sh
set -e

# Lê a senha no psql e formata como literal SQL, inclusive quando há aspas.
: "${IANE_APP_PASSWORD:?Defina IANE_APP_PASSWORD}"

psql -X -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'EOSQL'
  \getenv app_password IANE_APP_PASSWORD
  BEGIN;

  SELECT CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'iane_app')
    THEN format('ALTER ROLE iane_app PASSWORD %L', :'app_password')
    ELSE format(
      'CREATE ROLE iane_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT CONNECTION LIMIT 50 PASSWORD %L',
      :'app_password'
    )
  END \gexec

  REVOKE ALL ON SCHEMA public FROM PUBLIC;
  REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
  REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC;

  GRANT USAGE ON SCHEMA public TO iane_app;

  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE collaborators TO iane_app;
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE phone_lines TO iane_app;
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE devices TO iane_app;
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE movements TO iane_app;
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE terms_documents TO iane_app;
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE system_users TO iane_app;
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE audit_logs TO iane_app;
  -- Em volumes novos, estas tabelas são criadas pela automigração da aplicação.
  SELECT 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.system_catalogs TO iane_app'
   WHERE to_regclass('public.system_catalogs') IS NOT NULL \gexec
  SELECT 'GRANT SELECT, INSERT, UPDATE ON TABLE public.movement_requests TO iane_app'
   WHERE to_regclass('public.movement_requests') IS NOT NULL \gexec
  GRANT SELECT, INSERT ON TABLE public.computer_maintenances TO iane_app;
  GRANT SELECT, INSERT, UPDATE ON TABLE public.computer_remote_access TO iane_app;

  GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO iane_app;
  COMMIT;
EOSQL
