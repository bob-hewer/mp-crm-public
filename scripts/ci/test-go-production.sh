#!/usr/bin/env bash
# Verify one locally built runtime image with fresh data and a cold restart.
set -euo pipefail

if [[ $# != 1 || -z ${1:-} ]]; then
    echo 'Usage: bash scripts/ci/test-go-production.sh IMAGE' >&2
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
            docker compose logs --tail 60 server >&2 || true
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
start() {
    bash scripts/dev/test-up.sh --no-build --wait --wait-timeout 180 server
    [[ $(docker compose port server 3200) == "$address" ]]
    server mpcrm status
    server mpcrm postgres status
    server mpcrm redis status
    server mpcrm --output ndjson storage status | "${probe[@]}" storage
    server mpcrm jobs status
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
start
server sh -ec '
    test "$(id -u)" = 10001
    if command -v go >/dev/null; then exit 1; fi
    test ! -e /usr/local/go
    test ! -e /workspace/mp-backend
    test ! -e go.mod
'
revision=$(server mpcrm metadata status)
saved=$(server mpcrm metadata save "$revision" '{"ContainerSave":{"fields":{"name":{"type":"short_text"}}}}')
"${probe[@]}" setup "$address" "$temporary" "$COMPOSE_PROJECT_NAME" "$address"
initial_state=$(state)

docker compose down
start
restarted_state=$(state)
[[ $initial_state == "$restarted_state" ]] || { echo "Installation state changed" >&2; exit 1; }
[[ $(server mpcrm metadata status) == "$saved" ]] || { echo "Metadata revision changed" >&2; exit 1; }
"${probe[@]}" restart "$address" "$temporary" "$COMPOSE_PROJECT_NAME" "$address"
echo "Production Go image passed installation and restart checks."
