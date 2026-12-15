#!/bin/sh
set -eu

# The stock entrypoint uses this separate administrator only to initialize PGDATA.
POSTGRES_USER=mpcrm_bootstrap
if [ "$DB_USER" = "$POSTGRES_USER" ]; then
    POSTGRES_USER=mpcrm_bootstrap_admin
fi
POSTGRES_PASSWORD=$(od -An -N32 -tx1 /dev/urandom | tr -d '[:space:]')
[ "${#POSTGRES_PASSWORD}" -eq 64 ]
export POSTGRES_USER POSTGRES_PASSWORD
export POSTGRES_DB="$DB_NAME" POSTGRES_APP_USER="$DB_USER" POSTGRES_APP_PASSWORD="$DB_PASSWORD"
export POSTGRES_INITDB_ARGS='--auth-host=scram-sha-256 --auth-local=scram-sha-256'
export POSTGRES_HOST_AUTH_METHOD=scram-sha-256 PGPORT="${DB_PORT:-5432}"
unset DB_PASSWORD

exec /usr/local/bin/docker-entrypoint.sh postgres -p "$PGPORT" -c listen_addresses=0.0.0.0
