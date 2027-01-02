#!/usr/bin/env bash
# Each runner owns short-lived services. Only the database factory needs
# CREATEDB. The daemon tests use an ordinary login on a separate database.
set -euo pipefail

usage() {
    echo 'Usage: test-go.sh core | application | postgres SHARD TOTAL (one-based)' >&2
    exit 2
}
case ${1:-} in
    core|application) [[ $# == 1 ]] || usage ;;
    postgres)
        [[ $# == 3 && $2 =~ ^[1-9][0-9]*$ && $3 =~ ^[1-9][0-9]*$ ]] || usage
        (( $2 <= $3 )) || usage
        ;;
    *) usage ;;
esac
unset MPCRM_TEST_S3_ENDPOINT MPCRM_TEST_WIDE_QUERIES MPCRM_TEST_UNIQUE_SETS

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
cd "$root/mp-backend"
tmp=$(mktemp -d)
pg=
redis=
cleanup() {
    local status=$?
    trap - EXIT
    trap '' INT TERM
    for id in "$redis" "$pg"; do
        if [[ -n $id ]]; then docker rm -f -v "$id" >/dev/null || status=1; fi
    done
    rm -rf -- "$tmp"
    exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

export DB_HOST=127.0.0.1 REDIS_HOST=127.0.0.1 DB_USER=fixture_user DB_NAME=fixture
export DB_PASSWORD REDIS_PASSWORD
DB_PASSWORD=$(openssl rand -hex 20)
REDIS_PASSWORD=$(openssl rand -hex 20)
admin_password=$(openssl rand -hex 20)
pg=$(docker run -d --rm -p 127.0.0.1::5432 \
    -e POSTGRES_PASSWORD="$admin_password" -e POSTGRES_DB="$DB_NAME" \
    -e POSTGRES_APP_USER="$DB_USER" -e POSTGRES_APP_PASSWORD="$DB_PASSWORD" \
    -v "$root/deploy/go-dev/10-crm-owner.sql:/docker-entrypoint-initdb.d/10-crm-owner.sql:ro" \
    postgres:19.0-alpine)
redis=$(docker run -d --rm -p 127.0.0.1::6379 -e REDIS_PASSWORD \
    -v "$root/deploy/go-dev/start-redis.sh:/start-redis.sh:ro" \
    --entrypoint /bin/sh redis:8.12.2-alpine /start-redis.sh)
export DB_PORT REDIS_PORT
DB_PORT=$(docker port "$pg" 5432/tcp)
DB_PORT=${DB_PORT##*:}
REDIS_PORT=$(docker port "$redis" 6379/tcp)
REDIS_PORT=${REDIS_PORT##*:}
# Ignore the temporary socket-only PostgreSQL bootstrap server.
deadline=$((SECONDS + 90))
until docker exec -e PGPASSWORD="$DB_PASSWORD" "$pg" psql -h 127.0.0.1 -U "$DB_USER" -d "$DB_NAME" -XwAtqc 'SELECT 1' >/dev/null 2>&1 &&
    [[ $(docker exec -e REDISCLI_AUTH="$REDIS_PASSWORD" "$redis" redis-cli --raw ping) == PONG ]]; do
    if (( SECONDS >= deadline )); then echo 'PostgreSQL or Redis did not become ready' >&2; exit 1; fi
    sleep 1
done

export MPCRM_TEST_METADATA_DATABASE_URL="postgres://postgres:$admin_password@127.0.0.1:$DB_PORT/postgres?sslmode=disable"
export MPCRM_TEST_DRAFT_REDIS_URL="redis://:$REDIS_PASSWORD@127.0.0.1:$REDIS_PORT"
export MPCRM_ENV_FILE="$tmp/empty.env" METADATA_DIR="$tmp/metadata" STORAGE_DIR="$tmp/storage"
touch "$MPCRM_ENV_FILE"
mkdir "$METADATA_DIR" "$STORAGE_DIR"

export MPCRM_TEST_SESSION_STORAGE=1

# Missing services, permission checks skipped as root and missing binaries
# must fail CI. Only opt-in measurements and the external S3 test may skip.
run_tests() {
    local log="$tmp/tests.log"
    if ! go test -v -race -count=1 -p 4 -timeout=15m "$@" >"$log" 2>&1; then
        cat "$log"
        return 1
    fi
    awk '
        /^ok[[:space:]]/ { print }
        /^[[:space:]]*--- SKIP:/ {
            print
            if ($3 !~ /^(TestS3CompatibleServerRoundTrip|TestWideQueryMatrix|TestWideQueryFilterCost|TestWideOrderQuery|TestWideRelationMatrix|TestUniqueSetMatrix)$/) bad=1
        }
        END { if (bad) { print "Unexpected skipped tests"; exit 1 } }
    ' "$log"
}

case $1 in
    core)
        go mod tidy -diff
        files=$(gofmt -l .)
        if [[ -n $files ]]; then printf '%s\n' "$files"; exit 1; fi
        go vet ./...
        go run ./tools/webopenapi -origin http://localhost:3300 >/dev/null
        go list ./... >"$tmp/packages"
        mapfile -t packages < <(grep -vxE 'mpcrm/(cmd|internal/(app|postgres))' "$tmp/packages")
        run_tests "${packages[@]}"
        ;;
    application)
        # Process tests bootstrap the complete schema and must not affect
        # application tests, even through database-wide LISTEN channels.
        docker exec "$pg" createdb -U postgres -O "$DB_USER" fixture_cli
        DB_NAME=fixture_cli run_tests ./cmd -services
        # Transfer tests bootstrap multiple complete installations. Keep
        # both sets in this job with the same race and timeout guards.
        transfers='^TestSystemTransfer'
        run_tests -skip "$transfers" ./internal/app
        run_tests -run "$transfers" ./internal/app
        ;;
    postgres)
        # Partition top-level tests, never subtests. Check the actual run so
        # that a changed selector cannot silently drop a shard.
        go test -race -list '^(Test|Example|Fuzz)' ./internal/postgres >"$tmp/list"
        grep -E '^(Test|Example|Fuzz)' "$tmp/list" | LC_ALL=C sort |
            awk -v shard="$2" -v count="$3" '(NR-1) % count == shard-1' >"$tmp/planned"
        [[ -s $tmp/planned ]] || { echo "Empty PostgreSQL shard" >&2; exit 1; }
        echo "PostgreSQL shard $2/$3 ($(wc -l <"$tmp/planned") tests)"
        run_tests -run "^($(paste -sd '|' "$tmp/planned"))$" ./internal/postgres
        awk '/^=== RUN / && $3 !~ /\// {print $3}' "$tmp/tests.log" | LC_ALL=C sort >"$tmp/actual"
        diff -u "$tmp/planned" "$tmp/actual"
        ;;
esac
