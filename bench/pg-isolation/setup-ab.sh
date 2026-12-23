#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
umask 077
unset PGHOST PGDATABASE PGUSER PGPORT PGOPTIONS PGSSLMODE PGPASSWORD PGSERVICE
initdb --no-locale -E UTF8 --auth-local=trust --auth-host=scram-sha-256 -D db >/dev/null
openssl req -x509 -newkey rsa:2048 -nodes -keyout db/server.key -out db/server.crt -days 1 -subj "/CN=127.0.0.1" -addext "subjectAltName=IP:127.0.0.1" 2>/dev/null
printf '%s\n' 'hostnossl all all 127.0.0.1/32 reject' 'hostssl relaycast relaycast_owner,relaycast_runtime 127.0.0.1/32 scram-sha-256' 'host all all 0.0.0.0/0 reject' 'local all all trust' >db/pg_hba.conf
pg_ctl -D db -o "-k $PWD -h 127.0.0.1 -p 57863 -c ssl=on -c max_connections=96 -c shared_buffers=96MB -c log_statement=none -c shared_preload_libraries=pg_stat_statements" -l "$PWD/pg.log" start
export PGHOST="$PWD" PGPORT=57863
createdb relaycast
owner=$(openssl rand -hex 24); runtime=$(openssl rand -hex 24)
psql -d relaycast -X -v ON_ERROR_STOP=1 <<SQL
CREATE ROLE relaycast_owner LOGIN PASSWORD '$owner';
CREATE ROLE relaycast_runtime LOGIN PASSWORD '$runtime';
ALTER SCHEMA public OWNER TO relaycast_owner;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO relaycast_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE relaycast_owner IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO relaycast_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE relaycast_owner IN SCHEMA public GRANT SELECT, USAGE, UPDATE ON SEQUENCES TO relaycast_runtime;
REVOKE TEMP, CREATE ON DATABASE relaycast FROM PUBLIC;
GRANT TEMP ON DATABASE relaycast TO relaycast_owner;
SQL
printf 'postgres://relaycast_owner:%s@127.0.0.1:57863/relaycast?sslmode=verify-full' "$owner" >owner-url
printf 'postgres://relaycast_runtime:%s@127.0.0.1:57863/relaycast?sslmode=verify-full' "$runtime" >runtime-url
openssl rand -hex 40 >internal
openssl rand -hex 40 >bootstrap
