#!/usr/bin/env bash
# Verify one locally built runtime image with fresh data and a cold restart.
set -euo pipefail

if [[ -z ${1:-} || ($# -gt 1 && $2 != --benchmark && ! ($2 == --backup-cli && $# == 3)) ]]; then
    echo 'Usage: bash scripts/ci/test-go-production.sh IMAGE [--benchmark [options] | --backup-cli PATH]' >&2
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
export PGPASSWORD="$DB_PASSWORD"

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
    docker compose exec -T -e PGPASSWORD db \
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
        test ! -e custom/metadata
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
echo "Checking isolated recovery without storage contents"
python3 -I deploy/tests/go_backup.py
backup=(python3 -I "${3:-deploy/go-backup.py}")
server sh -ec '
    cd /var/lib/mpcrm/mpcrm/storage-data
    mkdir -p files/_staged
    echo excluded-snapshot-payload >files/_staged/omit-me
'
"${backup[@]}" create --project "$COMPOSE_PROJECT_NAME" "$temporary/no-settings"
check_ready
check_persistence

echo "Checking recovery of accepted settings after an interrupted address change"
cat >"$temporary/inputs.yaml" <<'YAML'
services:
  server:
    environment:
      WORKFLOW_HTTP_ORIGINS: https://source.example.org
      YANDEX_OAUTH_CLIENT_ID: source-client
      YANDEX_OAUTH_CLIENT_SECRET: fixture-secret-yandex
YAML
export COMPOSE_FILE="$COMPOSE_FILE:$temporary/inputs.yaml"
start ready
"${probe[@]}" settings "$address" "$temporary" "$COMPOSE_PROJECT_NAME" "$address"
wait_for_state ready
"${probe[@]}" trial "$address" "$temporary" "$COMPOSE_PROJECT_NAME" "$address"
wait_for_state awaiting_address_login
# Leave a genuine encrypted trial in the paused source, as if its cleanup failed.
server sh -ec 'cd /var/lib/mpcrm/mpcrm/settings; cp -p trial saved-trial'
docker compose restart server
wait_for_state ready
server mpcrm --output ndjson status | grep -q '"settingsFailure":"interrupted"'
server mpcrm maintenance enter
server sh -ec 'cd /var/lib/mpcrm/mpcrm/settings; mv saved-trial trial'
private="$temporary/secrets"
"${backup[@]}" create --project "$COMPOSE_PROJECT_NAME" --secrets "$private" "$temporary/snapshot"
wait_for_state maintenance
check_disconnected
server mpcrm maintenance leave
check_ready
check_persistence
python3 -I - "$temporary/snapshot" "$private" <<'PYTHON'
import json, pathlib, sys, tarfile
root, private = map(pathlib.Path, sys.argv[1:])
assert json.loads((root / "manifest.json").read_bytes())["format"] == "mpcrm-go-compose-v2"
with tarfile.open(root / "state.tar") as archive:
    assert not any(p.startswith("mpcrm/custom/") for p in archive.getnames())
    assert {p for p in archive.getnames() if p.startswith("mpcrm/metadata/")} == {
        "mpcrm/metadata/installed", "mpcrm/metadata/maintenance"
    }
    assert [p for p in archive.getnames() if p.startswith("mpcrm/settings")] == ["mpcrm/settings/accepted"]
for path in (root / "manifest.json", root / "state.tar"):
    data = path.read_bytes()
    assert b"excluded-snapshot-payload" not in data
    assert b"fixture-secret" not in data and b"fixture-pg-password" not in data and b"fixture-redis-password" not in data
    assert (private / "settings-key/key").read_bytes().strip() not in data
PYTHON
mv "$private/settings-key/key" "$private/held"
for scenario in missing wrong; do
    if [[ $scenario == wrong ]]; then
        (umask 077; printf '%064d\n' 0 >"$private/settings-key/key")
    fi
    if "${backup[@]}" verify "$temporary/snapshot" --secrets "$private" >"$temporary/message" 2>&1; then
        echo "Accepted $scenario settings key" >&2
        exit 1
    fi
    grep -q 'settings-key/key' "$temporary/message"
    if grep -Eq '[0-9a-f]{64}|fixture-secret' "$temporary/message"; then exit 1; fi
done
mv "$private/held" "$private/settings-key/key"

(
    marker=$COMPOSE_PROJECT_NAME
    unset COMPOSE_PROJECT_NAME COMPOSE_FILE
    export COMPOSE_FILE="$temporary/recovery/compose.yaml"
    "${backup[@]}" restore "$temporary/snapshot" "$temporary/recovery" --secrets "$private"
    trap 'docker compose down --volumes' EXIT
    [[ $(server mpcrm migrate status) == current ]]
    server sh -ec '
        cd /var/lib/mpcrm/mpcrm
        test -f metadata/maintenance
        test -w metadata
        test ! -e custom/metadata
        test -f sessions/recovery-required
        test ! -e settings/trial
        for file in settings/accepted settings-key/key; do
            test "$(stat -c %u:%a "$file")" = 10001:600
        done
        test ! -e storage-data
    '
    record=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["id"])' "$temporary/browser-record.json")
    [[ $(docker compose exec -T -e PGPASSWORD db psql -XwAtq -h 127.0.0.1 \
        -U "$DB_USER" -d "$DB_NAME" -c "SELECT count(*) FROM mpcrm_records.lifecycle WHERE id='$record'") == 1 ]]
    docker compose exec -T redis sh -ec '
        export REDISCLI_AUTH="$REDIS_PASSWORD"
        key=$(redis-cli --raw --scan --pattern "mpcrm:drafts:*:record:ContainerSave:*")
        redis-cli --raw HGET "$key" body | grep -q -- "-draft"
    '
    # Only this disposable fixture is resumed. A recovery in the CLI stays paused.
    server mpcrm maintenance leave
    [[ $(server mpcrm metadata status) == "$saved" ]]
    [[ $(docker compose exec -T -e PGPASSWORD db psql -XwAtq -h 127.0.0.1 \
        -U "$DB_USER" -d "$DB_NAME" -c "SELECT count(*) FROM mpcrm_web_sessions WHERE revoked_at IS NULL") == 0 ]]
    server mpcrm status
    server mpcrm postgres status
    server mpcrm redis status
    "${probe[@]}" recovery "$address" "$temporary" "$marker" "$address"
)
check_persistence

# A syntactically valid but mismatched catalog must fail recovery and leave
# no new containers or volumes. The source remains available throughout.
python3 -I - "$temporary/snapshot" <<'PYTHON'
import hashlib, json, pathlib, sys
root = pathlib.Path(sys.argv[1])
file = root / "manifest.json"
data = json.loads(file.read_bytes())
data["config"]["revision"] = "0" * 64
file.write_text(json.dumps(data))
(root / "manifest.sha256").write_text(hashlib.sha256(file.read_bytes()).hexdigest() + "\n")
PYTHON
if "${backup[@]}" restore "$temporary/snapshot" "$temporary/failed" --secrets "$private"; then
    echo "Accepted the wrong catalog" >&2
    exit 1
fi
failed=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["name"])' "$temporary/failed/compose.yaml")
[[ $failed == mpcrm-recovery-* ]]
[[ -z $(docker ps -aq --filter "label=com.docker.compose.project=$failed") ]]
[[ -z $(docker volume ls -q --filter "label=com.docker.compose.project=$failed") ]]
[[ -z $(docker network ls -q --filter "label=com.docker.compose.project=$failed") ]]
check_persistence
