#!/usr/bin/env bash
# Verify one locally built runtime image with fresh data and a cold restart.
set -euo pipefail

if [[ -z ${1:-} || ($# -gt 1 && $2 != --benchmark) ]]; then
    echo 'Usage: bash scripts/ci/test-go-production.sh IMAGE [--benchmark [options]]' >&2
    exit 2
fi
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.."
docker image inspect -- "$1" >/dev/null
probe=(python3 -I scripts/dev/go_install_probe.py)
port=$("${probe[@]}" port)
address="127.0.0.1:$port"
temporary=$(mktemp -d)
project="mpcrm-go-production-${temporary##*.}-$$"
export COMPOSE_PROJECT_NAME="${project,,}" COMPOSE_DISABLE_ENV_FILE=1
export COMPOSE_FILE="$PWD/scripts/ci/go-production.compose.yaml"
unset COMPOSE_ENV_FILES COMPOSE_PROFILES DB_PORT REDIS_PORT POSTGRES_PORT REDIS_PUBLISH_PORT
export MPCRM_TEST_IMAGE="$1" MPCRM_TEST_PORT="$port"
export DB_NAME=mpcrm DB_USER=mpcrm DB_PASSWORD=fixture-pg-password REDIS_PASSWORD=fixture-redis-password

started=false
cleanup() {
    local status=$?
    trap - EXIT
    trap '' INT TERM
    if [[ $started == true ]]; then
        if ((status != 0)); then
            docker compose logs --tail 60 server db redis >&2 || true
        fi
        docker compose down --volumes || status=1
    fi
    rm -rf -- "$temporary"
    exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

server() { docker compose exec -T server "$@"; }

# A new installation and a paused one both serve the CLI while the web
# healthcheck is still failing. Only a ready application should be healthy.
wait_for_state() {
    local expected=$1 cid health observed deadline=$((SECONDS + 180))
    cid=$(docker compose ps -aq server)
    while true; do
        health=$(docker inspect -f '{{.State.Status}} {{.State.Health.Status}}' "$cid")
        [[ $health == running\ * ]] || { echo "Server stopped ($health)" >&2; return 1; }
        # A listener may still be opening on the first attempt. Once the CLI
        # responds, require its final result even if the exit code was zero.
        if observed=$(server mpcrm --output ndjson status); then
            observed=$("${probe[@]}" status <<<"$observed")
        else
            observed=unavailable
        fi
        if [[ $observed == "$expected" && ($expected != ready || $health == "running healthy") ]]; then
            echo "Go reports $observed"
            return
        fi
        if (( SECONDS >= deadline )); then
            echo "Expected $expected, got $observed ($health)" >&2
            return 1
        fi
        sleep 1
    done
}

start() {
    bash scripts/dev/test-up.sh --no-build server
    [[ $(docker compose port server 3200) == "$address" ]]
    wait_for_state "$1"
}

# Query as the ordinary CRM login. The daemon connects from another
# container. Both psql and the database healthcheck use loopback.
database_connections() {
    docker compose exec -T -e PGPASSWORD="$DB_PASSWORD" db \
        psql -XwAtq -h 127.0.0.1 -U "$DB_USER" -d "$DB_NAME" -v ON_ERROR_STOP=1 -c \
        "SELECT count(*) FROM pg_catalog.pg_stat_activity
         WHERE datname=current_database() AND usename=current_user
           AND client_addr <> inet_client_addr()"
}

redis_connections() {
    # Exclude clients inside Redis's container, including this connection.
    docker compose exec -T redis sh -ec '
        REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli -e --raw -h 127.0.0.1 -p "$REDIS_PORT" CLIENT LIST
    ' | awk '/ addr=/ && !/ addr=127[.]0[.]0[.]1:/ {n++} END {print n+0}'
}

check_ready() {
    [[ $(server mpcrm migrate status) == current ]]
    server mpcrm status
    server mpcrm postgres status
    server mpcrm redis status
    server mpcrm --output ndjson storage status | "${probe[@]}" storage
    server mpcrm jobs status
    [[ $(redis_connections) =~ ^[1-9][0-9]*$ ]] || { echo "No Redis clients detected" >&2; exit 1; }
    [[ $(database_connections) =~ ^[1-9][0-9]*$ ]] || { echo "No PostgreSQL clients detected" >&2; exit 1; }
}

expect_paused() {
    local status=0
    server mpcrm --output ndjson "$@" >"$temporary/rejected.ndjson" || status=$?
    [[ $status == 1 ]] || { echo "Expected $1 to fail while paused, got exit $status" >&2; exit 1; }
    "${probe[@]}" paused <"$temporary/rejected.ndjson"
}

check_disconnected() {
    # Port forwarding may accept the TCP connection and then reset it when
    # the application has closed its listener. No HTTP response is expected.
    python3 -I - "$port" <<'PY'
import http.client
import sys

client = http.client.HTTPConnection("127.0.0.1", int(sys.argv[1]), timeout=3)
try:
    client.request("GET", "/api/web/iam/session")
    raise SystemExit(f"Paused API returned HTTP {client.getresponse().status}")
except ConnectionError:
    pass
finally:
    client.close()
PY
    [[ $(redis_connections) == 0 ]] || { echo "Application still connected to Redis" >&2; exit 1; }
    [[ $(database_connections) == 0 ]] || { echo "Application still connected to PostgreSQL" >&2; exit 1; }
}

state() {
    server sh -ec '
        cd /var/lib/mpcrm/mpcrm
        for key in filestore/key webhooks/key; do
            test "$(stat -c %a "$key")" = 600
            grep -Eq "^[0-9a-f]{64}$" "$key"
        done
        if cmp -s filestore/key webhooks/key; then exit 1; fi
        sha256sum filestore/key webhooks/key sessions/identity metadata/installed storage-data/.mpcrm-volume
    '
}

# Do not adopt existing containers or persistent data, even on a name collision.
volumes=$(docker volume ls -q --filter "name=^${COMPOSE_PROJECT_NAME}_")
containers=$(docker ps -aq --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME")
[[ -z $volumes && -z $containers ]] || { echo "Test project already exists" >&2; exit 1; }
started=true
echo "Checking $MPCRM_TEST_IMAGE in $COMPOSE_PROJECT_NAME at $address"
start migration_required
[[ $(server mpcrm migrate status) == required ]]
server mpcrm migrate --start
wait_for_state ready
check_ready
server sh -ec '
    test "$(id -u)" = 10001
    if command -v go >/dev/null; then exit 1; fi
    test ! -e /usr/local/go
    test ! -e /workspace/mp-backend
    test ! -e go.mod
'
# Use the same clean install, readiness checks and teardown for local load tests.
if [[ ${2:-} == --benchmark ]]; then
    shift 2
    python3 -I scripts/dev/benchmark_tables.py "$@"
    exit 0
fi
revision=$(server mpcrm metadata status)
saved=$(server mpcrm metadata save "$revision" '{"ContainerSave":{"fields":{"name":{"type":"short_text"}}}}')
"${probe[@]}" setup "$address" "$temporary" "$COMPOSE_PROJECT_NAME" "$address"
initial_state=$(state)

check_persistence() {
    [[ $(state) == "$initial_state" ]] || { echo "Installation state changed" >&2; exit 1; }
    [[ $(server mpcrm metadata status) == "$saved" ]] || { echo "Metadata revision changed" >&2; exit 1; }
    "${probe[@]}" restart "$address" "$temporary" "$COMPOSE_PROJECT_NAME" "$address"
}

echo "Checking normal restart of an installed database"
docker compose down
start ready
check_ready
check_persistence

echo "Checking maintenance, cache clearing and paused restart"
server mpcrm maintenance enter
wait_for_state maintenance
check_disconnected
expect_paused metadata save "$saved" '{"BlockedWrite":{"fields":{"name":{"type":"short_text"}}}}'
server mpcrm --output ndjson cache clear | "${probe[@]}" cache
check_disconnected
docker compose down
start maintenance
expect_paused migrate --start
[[ $(server mpcrm migrate status) == current ]]
check_disconnected
server mpcrm maintenance leave
wait_for_state ready
check_ready
check_persistence
echo "Production Go image passed installation, restart and maintenance checks."
