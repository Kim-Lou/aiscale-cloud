#!/bin/bash
set -euo pipefail
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
\getenv runtime_password AISCALE_DB_PASSWORD
CREATE ROLE aiscale_app LOGIN PASSWORD :'runtime_password';
GRANT CONNECT ON DATABASE aiscale TO aiscale_app;
GRANT USAGE ON SCHEMA public TO aiscale_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO aiscale_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO aiscale_app;
SQL
