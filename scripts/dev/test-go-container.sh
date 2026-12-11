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
unset POSTGRES_PORT REDIS_PUBLISH_PORT COMPOSE_FILE COMPOSE_ENV_FILES COMPOSE_PROFILES
compose=(docker compose --env-file "$fixture/.env" -p "$COMPOSE_PROJECT_NAME" -f "$fixture/docker-compose.yaml")
started=false

cleanup() {
    local status=$?
    trap - EXIT
    if [[ $started == true ]]; then
        if ! "${compose[@]}" down --volumes --remove-orphans --rmi all; then
            echo "Could not remove test project $COMPOSE_PROJECT_NAME." >&2
            status=1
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
cp --parents Dockerfile .dockerignore docker-compose.yaml scripts/dev/test-up.sh "$fixture"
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
ENV
"${compose[@]}" config --format json >"$temporary/compose.json"
python3 -I - "$temporary/compose.json" "$COMPOSE_PROJECT_NAME" <<'PY'
import json
import sys
from pathlib import Path

cfg = json.loads(Path(sys.argv[1]).read_text())
project = sys.argv[2]
assert cfg["name"] == project, "unexpected project name"
services = cfg["services"]
assert set(services) == {"install", "backend"}, "expected one installer and one backend"
image = services["backend"]["image"]
assert image == services["install"]["image"] and image.startswith(project + "-"), "shared image tag"
for volume in cfg["volumes"].values():
    assert not volume.get("external") and volume["name"].startswith(project + "_"), "shared volume"
for port in services["backend"]["ports"]:
    assert port["host_ip"] == "127.0.0.1" and str(port.get("published", "0")) == "0", "unsafe port"
PY

# Detached startup returns before the installer exits and before the first
# health probe. Wait for those independent results before making assertions.
launch() {
    bash scripts/dev/test-up.sh "$@"
    local installer
    installer=$(docker compose ps -aq install)
    if [[ $(timeout 150 docker wait "$installer") != 0 ]]; then
        docker compose logs install >&2
        return 1
    fi
    local deadline=$((SECONDS + 45))
    until [[ $(docker inspect -f '{{.State.Health.Status}}' "$(docker compose ps -aq backend)") == healthy ]]; do
        (( SECONDS < deadline )) || return 1
        sleep 1
    done
}
backend() { "${compose[@]}" exec -T backend "$@"; }

check_services() {
    local install_id
    install_id=$("${compose[@]}" ps -aq install)
    backend_id=$("${compose[@]}" ps -q backend)
    [[ -n $install_id && -n $backend_id ]] || fail "missing install or backend container"
    [[ $(docker inspect -f '{{.State.Status}} {{.State.ExitCode}}' "$install_id") == "exited 0" ]] ||
        fail "installer did not exit successfully"
    [[ $(docker inspect -f '{{.State.Health.Status}}' "$backend_id") == healthy ]] || fail "unhealthy backend"
    backend_image=$(docker inspect -f '{{.Image}}' "$backend_id")
    [[ $(docker inspect -f '{{.Image}}' "$install_id") == "$backend_image" ]] || fail "installer image mismatch"
    local port address
    for port in 5432 6379; do
        address=$("${compose[@]}" port backend "$port")
        [[ $address =~ ^127\.0\.0\.1:[1-9][0-9]*$ ]] || fail "unexpected published address for $port: $address"
    done
}

# One line combines both fields so equality checks detect either a process or an instance change.
identity() {
    backend mpcrm --output ndjson status | python3 -I -c '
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
    backend env PGPASSWORD="$password" psql -X -w -qAt -v ON_ERROR_STOP=1 \
        -h 127.0.0.1 -p 5432 -U fixture_user -d fixture "$@"
}
redis() {
    local password=$1
    shift
    backend env REDISCLI_AUTH="$password" redis-cli --raw -e -h 127.0.0.1 -p 6379 "$@"
}
check_data() {
    [[ $(sql fixture-pg-password -c 'SELECT marker FROM container_test') == "$COMPOSE_PROJECT_NAME" ]] ||
        fail "PostgreSQL marker was lost"
    [[ $(redis fixture-redis-password GET container_test) == "$COMPOSE_PROJECT_NAME" ]] ||
        fail "Redis marker was lost"
}

started=true
echo "Testing fresh installation in $COMPOSE_PROJECT_NAME"
[[ ! -e custom ]] || fail "fixture already has a custom directory"
launch
check_services
[[ -d custom ]] || fail "Compose did not create ./custom"
# The local Docker daemon may create a missing bind directory as root.
# Only adjust ownership inside this disposable test fixture.
backend chown "$(id -u):$(id -g)" /workspace/custom
printf 'from the host\n' >custom/marker
[[ $(backend cat /workspace/custom/marker) == 'from the host' ]] || fail "backend cannot see host files"
backend sh -c 'printf "from the container\n" >> /workspace/custom/marker'
check_custom() {
    [[ $(cat custom/marker) == $'from the host\nfrom the container' ]] || fail "host file changed"
    [[ $(backend cat /workspace/custom/marker) == "$(cat custom/marker)" ]] || fail "bind mount changed"
}
check_custom
# No host toolchain, module cache or network may be required after the build.
docker run --rm --network none --entrypoint sh "$backend_image" -ec '
    go version
    test ! -f .env
    export GOPROXY=off
    go mod download
    go mod verify
    gosu crm go test -mod=readonly ./...
'
first_identity=$(identity)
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
backend mpcrm --output ndjson echo -t "$message" -n 2 --interval-ms 0 | python3 -I -c '
import json, sys
frames = [json.loads(line) for line in sys.stdin]
assert [f["data"]["text"] for f in frames if f["type"] == "item"] == [sys.argv[1]] * 2
assert frames[-1]["type"] == "result" and frames[-1]["exitCode"] == 0 and frames[-1]["data"]["count"] == 2
' "$message"

echo "Testing repeated startup and persistence across stop/start"
launch
check_services
[[ $(identity) == "$first_identity" ]] || fail "repeated startup replaced the daemon"

docker compose restart backend
launch
check_custom
docker compose down
[[ -f custom/marker ]] || fail "down removed host data"
[[ -z $("${compose[@]}" ps -q backend) ]] || fail "backend still running after stop"
launch
check_services
restarted_identity=$(identity)
[[ ${restarted_identity% *} != "${first_identity% *}" ]] || fail "restart reused the instance ID"
check_data

echo "Testing a source update followed by a rejected rollback"
source_file=mp-backend/cmd/main.go
cp -p "$source_file" "$temporary/original.go"
printf '\n// Go development container integration fixture.\n' >>"$source_file"
previous_image=$backend_image
launch --build
check_services
updated_identity=$(identity)
[[ $backend_image != "$previous_image" && ${updated_identity% *} != "${restarted_identity% *}" ]] ||
    fail "updated source did not replace the running image and instance"
check_data
check_custom

echo "Testing graceful shutdown"
backend mpcrm --output ndjson shutdown | python3 -I -c '
import json, sys
frames = [json.loads(line) for line in sys.stdin]
terminal = frames[-1]
assert terminal["type"] == "result" and terminal["exitCode"] == 0
data = terminal["data"]
assert data["state"] == "stopping"
assert "{} {}".format(data["instanceId"], data["pid"]) == sys.argv[1]
' "$updated_identity"
exit_code=$(timeout 120 docker wait "$backend_id")
[[ $exit_code == 0 ]] || fail "backend exited with code $exit_code after shutdown"
# Compose can replace the old container before the installer rejects a rollback.
cp -p "$temporary/original.go" "$source_file"
if launch --build >"$temporary/rollback.log" 2>&1; then
    fail "rollback unexpectedly succeeded"
fi
grep -Fq 'Rollback' "$temporary/rollback.log" || { cat "$temporary/rollback.log" >&2; fail "wrong failure"; }
[[ $(timeout 30 docker wait "$(docker compose ps -aq backend)") != 0 ]] || fail "rejected revision started"
[[ -f custom/marker ]] || fail "rollback removed host data"
echo "Go development container integration checks passed."
