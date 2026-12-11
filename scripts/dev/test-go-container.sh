#!/usr/bin/env bash
# Exercises the native Compose lifecycle in a disposable checkout.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
temporary=$(mktemp -d)
fixture="$temporary/project"
project="mpcrm-go-test-${temporary##*.}-$$"
export COMPOSE_PROJECT_NAME="${project,,}"

# Only the disposable project may supply ports, credentials and Compose options.
unset DB_HOST DB_PORT DB_USER DB_NAME DB_PASSWORD REDIS_HOST REDIS_PORT REDIS_PASSWORD
unset MPCRM_ENV_FILE HTTP_HOST HTTP_PORT HTTP_PUBLISH_PORT
unset POSTGRES_PORT REDIS_PUBLISH_PORT COMPOSE_FILE COMPOSE_ENV_FILES COMPOSE_PROFILES
compose=(docker compose --env-file "$fixture/.env" -p "$COMPOSE_PROJECT_NAME" -f "$fixture/docker-compose.yaml")
started=false

cleanup() {
    local status=$?
    trap - EXIT
    if [[ $started == true ]]; then
        if ! "${compose[@]}" down --volumes --remove-orphans; then
            echo "Could not remove test project $COMPOSE_PROJECT_NAME." >&2
            status=1
        fi
        if docker image inspect "$go_image" >/dev/null 2>&1; then
            docker image rm "$go_image" || status=1
        fi
    fi
    rm -rf -- "$temporary"
    exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

fail() { echo "FAIL: $*" >&2; exit 1; }

mkdir -p "$fixture"
cd "$root"
cp --parents Dockerfile .dockerignore docker-compose.yaml scripts/dev/test-up.sh mpcrm-data/custom/.gitkeep "$fixture"
# Copy only build inputs, never a developer's .env, runtime files, binaries or caches.
find deploy/go-dev -type f \( -name '*.sh' -o -name '*.sql' -o -name mpcrm \) -print0 |
    xargs -0 -r cp --parents -t "$fixture" --
if [[ -e .git ]]; then
    git ls-files -z -- mp-backend/go.mod mp-backend/go.sum \
        ':(glob)mp-backend/cmd/**/*.go' ':(glob)mp-backend/internal/**/*.go' |
        xargs -0 -r cp --parents -t "$fixture" --
else
    # The same suite also runs from an extracted source archive.
    cp --parents mp-backend/go.mod mp-backend/go.sum "$fixture"
    find mp-backend/cmd mp-backend/internal -type f -name '*.go' -print0 |
        xargs -0 -r cp --parents -t "$fixture" --
fi
cd "$fixture"

cat > .env <<'ENV'
DB_HOST=db
DB_PORT=5432
DB_NAME=fixture
DB_USER=fixture_user
DB_PASSWORD=fixture-pg-password
REDIS_HOST=redis
REDIS_PORT=6379
REDIS_PASSWORD=fixture-redis-password
POSTGRES_PORT=0
REDIS_PUBLISH_PORT=0
HTTP_PUBLISH_PORT=0
ENV
"${compose[@]}" config --format json >"$temporary/compose.json"
go_image=$(python3 -I - "$temporary/compose.json" "$COMPOSE_PROJECT_NAME" <<'PY'
import json
import sys
from pathlib import Path

cfg = json.loads(Path(sys.argv[1]).read_text())
project = sys.argv[2]
assert cfg["name"] == project, "unexpected project name"
services = cfg["services"]
assert set(services) == {"db", "redis", "install", "server"}, "unexpected services"
image = services["server"]["image"]
assert image == services["install"]["image"] and image.startswith(project + "-"), "unsafe Go image tag"
assert image not in {services["db"]["image"], services["redis"]["image"]}, "unexpected data service image"
for volume in cfg["volumes"].values():
    assert not volume.get("external") and volume["name"].startswith(project + "_"), "shared volume"
for name, target in (("db", 5432), ("redis", 6379), ("server", 3300)):
    ports = services[name]["ports"]
    assert len(ports) == 1 and ports[0]["target"] == target, f"unexpected {name} ports"
    assert ports[0]["host_ip"] == "127.0.0.1" and str(ports[0].get("published", "0")) == "0", "unsafe port"
assert not services["install"].get("ports"), "unexpected installer port"
print(image)
PY
)

# Detached startup returns before the installer exits and before the first
# health probe. Wait for those independent results before making assertions.
launch() {
    local installer exit_code
    if ! bash scripts/dev/test-up.sh "$@"; then
        "${compose[@]}" logs --tail 150 >&2
        return 1
    fi
    installer=$("${compose[@]}" ps -aq install)
    if [[ -z $installer ]] || ! exit_code=$(timeout 150 docker wait "$installer") || [[ $exit_code != 0 ]]; then
        "${compose[@]}" logs --tail 150 >&2
        return 1
    fi
    wait_healthy server
}

wait_healthy() {
    local service=$1 id state deadline=$((SECONDS + 90))
    id=$("${compose[@]}" ps -aq "$service")
    [[ -n $id ]] || fail "missing $service container"
    while true; do
        state=$(docker inspect -f '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$id") || return 1
        [[ $state != "running healthy" ]] || return 0
        if [[ $state == exited* || $state == dead* ]] || (( SECONDS >= deadline )); then
            "${compose[@]}" logs --tail 150 >&2
            echo "$service did not become healthy ($state)" >&2
            return 1
        fi
        sleep 1
    done
}

server() { "${compose[@]}" exec -T server "$@"; }

check_services() {
    local install_id
    install_id=$("${compose[@]}" ps -aq install)
    server_id=$("${compose[@]}" ps -q server)
    [[ -n $install_id && -n $server_id ]] || fail "missing install or server container"
    [[ $(docker inspect -f '{{.State.Status}} {{.State.ExitCode}}' "$install_id") == "exited 0" ]] ||
        fail "installer did not exit successfully"
    server_image=$(docker inspect -f '{{.Image}}' "$server_id")
    [[ $(docker inspect -f '{{.Image}}' "$install_id") == "$server_image" ]] || fail "installer image mismatch"
    local service port address
    for service in db redis; do
        wait_healthy "$service"
        case $service in
            db) port=5432 ;;
            redis) port=6379 ;;
        esac
        address=$("${compose[@]}" port "$service" "$port")
        [[ $address =~ ^127\.0\.0\.1:[1-9][0-9]*$ ]] || fail "unexpected published address for $service: $address"
    done
}

# A restart can leave the Docker ID unchanged. StartedAt distinguishes that
# case from a data service that stayed up through a Go operation.
data_processes() {
    local service id
    for service in db redis; do
        id=$("${compose[@]}" ps -q "$service") || return 1
        [[ -n $id ]] || return 1
        docker inspect -f '{{.Id}} {{.State.StartedAt}}' "$id" || return 1
    done
}

# One line combines both fields so equality checks detect either a process or an instance change.
identity() {
    server mpcrm --output ndjson status | python3 -I -c '
import json, sys
frames = [json.loads(line) for line in sys.stdin]
results = [f for f in frames if f["type"] == "result"]
assert len(results) == 1 and results[0] == frames[-1] and results[0]["exitCode"] == 0
data = results[0]["data"]
assert data["applicationState"] == "ready" and data["instanceId"] and data["pid"] > 0
print(data["instanceId"], data["pid"])
'
}

sql() {
    local password=$1
    shift
    "${compose[@]}" exec -T db env PGPASSWORD="$password" psql -X -w -qAt -v ON_ERROR_STOP=1 \
        -h 127.0.0.1 -p 5432 -U fixture_user -d fixture "$@"
}
redis() {
    local password=$1
    shift
    "${compose[@]}" exec -T redis env REDISCLI_AUTH="$password" redis-cli --raw -e -h 127.0.0.1 -p 6379 "$@"
}
check_data() {
    [[ $(sql fixture-pg-password -c 'SELECT marker FROM container_test') == "$COMPOSE_PROJECT_NAME" ]] ||
        fail "PostgreSQL marker was lost"
    [[ $(redis fixture-redis-password GET container_test) == "$COMPOSE_PROJECT_NAME" ]] ||
        fail "Redis marker was lost"
}

check_data_processes() {
    [[ $(data_processes) == "$data_identity" ]] || fail "PostgreSQL or Redis restarted during a Go operation"
    check_data
}

started=true
echo "Testing fresh installation in $COMPOSE_PROJECT_NAME"
metadata=mpcrm-data/custom/metadata.json
printf '{"revision":1}\n' >"$metadata"
launch
check_services
data_identity=$(data_processes)
as_crm() { "${compose[@]}" exec -T --user crm server "$@"; }
[[ $(as_crm cat /data/mpcrm/custom/metadata.json) == '{"revision":1}' ]] || fail "server cannot read host metadata"
printf '{"revision":2}\n' >"$metadata"

# Install is a one-shot service. Exercise its configured mount with a disposable
# process rather than generating a fictitious migration during normal startup.
"${compose[@]}" run --rm --no-deps -T --entrypoint sh install -ec '
    umask 0007
    echo forward > /data/mpcrm/installer/test-plan
    echo reverse > /data/mpcrm/installer/test-rollback
'
as_crm sh -ec '
    umask 0007
    echo upload > /data/mpcrm/files/test-file
    echo archive > /data/mpcrm/backups/test-backup
'
for file in installer/test-plan installer/test-rollback files/test-file backups/test-backup; do
    [[ -w mpcrm-data/$file ]] || fail "host cannot edit $file"
done
check_custom() {
    [[ $(as_crm cat /data/mpcrm/custom/metadata.json) == '{"revision":2}' ]] || fail "metadata edit not visible"
    [[ $(cat mpcrm-data/installer/test-plan) == forward && $(cat mpcrm-data/installer/test-rollback) == reverse ]] || fail "installer artifacts changed"
    [[ $(cat mpcrm-data/files/test-file) == upload && $(cat mpcrm-data/backups/test-backup) == archive ]] || fail "file service storage changed"
}
check_custom
# The project-specific Go image must support offline builds as its application user.
docker run --rm --network none --user crm --entrypoint sh "$server_image" -ec '
    go version
    test ! -f .env
    export GOPROXY=off
    go mod download
    go mod verify
    go test -mod=readonly ./...
'
# These process tests start a second daemon with its own test socket. A
# one-shot container gives it an independent TCP port namespace and access
# to the same fixture databases without publishing another host port.
"${compose[@]}" run --rm --no-deps -T --user crm --entrypoint sh server -ec '
    GOPROXY=off go test -count=1 -mod=readonly ./cmd -services
'
address=$("${compose[@]}" port server 3300)
python3 -I - "$address" <<'PYTHON'
import http.client
import sys
host, port = sys.argv[1].rsplit(":", 1)
assert host == "127.0.0.1"
for method, path in (("GET", "/"), ("POST", "/command")):
    connection = http.client.HTTPConnection(host, int(port), timeout=3)
    try:
        connection.request(method, path)
        assert connection.getresponse().status == 404, path
    finally:
        connection.close()
PYTHON

# Status runs a fresh authenticated probe. An outage must not replay a cached
# success, and the same running daemon must recover when the service returns.
check_connection() {
    server mpcrm --output ndjson "$1" status | python3 -I -c '
import json, sys
result = [json.loads(line) for line in sys.stdin][-1]
assert result["type"] == "result" and result["exitCode"] == 0 and result["data"]["connected"] is True
'
}
first_identity=$(identity)
for pair in db:postgres redis:redis; do
    service=${pair%:*}
    command=${pair#*:}
    check_connection "$command"
    "${compose[@]}" stop "$service"
    if server mpcrm "$command" status >"$temporary/connection.log" 2>&1; then
        fail "$command reported connected during an outage"
    fi
    grep -Fq "${command^^}_UNAVAILABLE" "$temporary/connection.log" || fail "wrong failure for $command"
    "${compose[@]}" start "$service"
    wait_healthy "$service"
    check_connection "$command"
done
[[ $(identity) == "$first_identity" ]] || fail "daemon restarted during a dependency outage"
data_identity=$(data_processes)
[[ $(sql fixture-pg-password -c 'SELECT pg_get_userbyid(datdba) = current_user AND NOT rolsuper FROM pg_database, pg_roles WHERE datname = current_database() AND rolname = current_user') == t ]] ||
    fail "configured login must own its database without superuser privileges"
if sql wrong-password -c 'SELECT 1' >"$temporary/pg-auth.log" 2>&1; then
    fail "PostgreSQL accepted an incorrect password"
fi
grep -qi 'password authentication failed' "$temporary/pg-auth.log" || fail "unexpected PostgreSQL connection error"
if redis wrong-password PING >"$temporary/redis-auth.log" 2>&1; then
    fail "Redis accepted an incorrect password"
fi
grep -Eq 'WRONGPASS|NOAUTH' "$temporary/redis-auth.log" || fail "unexpected Redis connection error"
sql fixture-pg-password -c 'CREATE TABLE container_test (marker text NOT NULL)'
sql fixture-pg-password -c "INSERT INTO container_test VALUES ('$COMPOSE_PROJECT_NAME')"
[[ $(redis fixture-redis-password SET container_test "$COMPOSE_PROJECT_NAME") == OK ]] || fail "Redis write failed"
check_data

message='Привет "fixture" {name}\path'
server mpcrm --output ndjson echo -t "$message" -n 2 --interval-ms 0 | python3 -I -c '
import json, sys
frames = [json.loads(line) for line in sys.stdin]
assert [f["data"]["text"] for f in frames if f["type"] == "item"] == [sys.argv[1]] * 2
assert frames[-1]["type"] == "result" and frames[-1]["exitCode"] == 0 and frames[-1]["data"]["count"] == 2
' "$message"

echo "Testing repeated startup and an isolated server restart"
launch
check_services
[[ $(identity) == "$first_identity" ]] || fail "repeated startup replaced the daemon"
check_data_processes

"${compose[@]}" restart server
wait_healthy server
restarted_identity=$(identity)
[[ ${restarted_identity% *} != "${first_identity% *}" ]] || fail "server restart reused the instance ID"
check_data_processes
check_custom

echo "Testing data persistence across a full project stop and start"
"${compose[@]}" down
[[ -f $metadata ]] || fail "down removed host data"
launch
check_services
data_identity=$(data_processes)
previous_identity=$(identity)
check_custom
check_data

echo "Testing a source update followed by a rejected rollback"
source_file=mp-backend/cmd/main.go
cp -p "$source_file" "$temporary/original.go"
printf '\n// Go development container integration fixture.\n' >>"$source_file"
previous_image=$server_image
launch --build
check_services
updated_identity=$(identity)
[[ $server_image != "$previous_image" && ${updated_identity% *} != "${previous_identity% *}" ]] ||
    fail "updated source did not replace the running image and instance"
check_data_processes
check_custom

echo "Testing graceful shutdown"
server mpcrm --output ndjson shutdown | python3 -I -c '
import json, sys
frames = [json.loads(line) for line in sys.stdin]
terminal = frames[-1]
assert terminal["type"] == "result" and terminal["exitCode"] == 0
data = terminal["data"]
assert data["state"] == "stopping"
assert "{} {}".format(data["instanceId"], data["pid"]) == sys.argv[1]
' "$updated_identity"
exit_code=$(timeout 120 docker wait "$server_id")
[[ $exit_code == 0 ]] || fail "server exited with code $exit_code after shutdown"
check_data_processes
[[ -f $metadata ]] || fail "shutdown removed host data"

cp -p "$temporary/original.go" "$source_file"
if launch --build >"$temporary/rollback.log" 2>&1; then
    fail "rollback unexpectedly succeeded"
fi
grep -Fq 'Rollback' "$temporary/rollback.log" || { cat "$temporary/rollback.log" >&2; fail "wrong failure"; }
installer=$("${compose[@]}" ps -aq install)
[[ -n $installer && $(docker inspect -f '{{.State.Status}} {{.State.ExitCode}}' "$installer") =~ ^exited\ [1-9][0-9]*$ ]] ||
    fail "installer did not reject the old revision"
rolled_back=$("${compose[@]}" ps -aq server)
# Compose may leave a dependency-blocked container in the created state.
if [[ -n $rolled_back && $(docker inspect -f '{{.State.Status}}' "$rolled_back") == running ]]; then
    if ! exit_code=$(timeout 120 docker wait "$rolled_back") || [[ $exit_code == 0 ]]; then
        fail "rejected revision started"
    fi
fi
check_data_processes
[[ -f $metadata ]] || fail "rollback removed host data"
echo "Go development container integration checks passed."
