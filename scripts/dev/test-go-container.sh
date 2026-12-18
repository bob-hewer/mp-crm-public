#!/usr/bin/env bash
# Exercises the native Compose lifecycle in a disposable checkout.
set -euo pipefail

fresh_only=false
case $#:${1:-} in
    0:) ;;
    1:--fresh-install) fresh_only=true ;;
    *) echo "Usage: bash scripts/dev/test-go-container.sh [--fresh-install]" >&2; exit 2 ;;
esac

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
probe="$root/scripts/dev/go_install_probe.py"
http_port=$(python3 -I "$probe" port "${MPCRM_TEST_HTTP_PORT:-}")
temporary=$(mktemp -d)
fixture="$temporary/project"
project="mpcrm-go-test-${temporary##*.}-$$"
export COMPOSE_PROJECT_NAME="${project,,}"

# Only the disposable project may supply ports, credentials and Compose options.
unset DB_HOST DB_PORT DB_USER DB_NAME DB_PASSWORD REDIS_HOST REDIS_PORT REDIS_PASSWORD
unset MPCRM_ENV_FILE MP_CRM_HOST HTTP_HOST HTTP_PORT HTTP_ENABLED HTTP_TRUSTED_ORIGIN HTTP_TRUSTED_PROXY
unset MAX_UPLOAD_SIZE_MIB METADATA_DIR STORAGE_DIR
unset LOGIN_ACCOUNT_ATTEMPTS LOGIN_IP_INITIAL_ATTEMPTS LOGIN_IP_AFTER_HOUR_ATTEMPTS LOGIN_IP_AFTER_DAY_ATTEMPTS
unset POSTGRES_PORT REDIS_PUBLISH_PORT COMPOSE_FILE COMPOSE_ENV_FILES COMPOSE_PROFILES COMPOSE_DISABLE_ENV_FILE
compose=(docker compose --env-file "$fixture/.env" -p "$COMPOSE_PROJECT_NAME" -f "$fixture/docker-compose.yaml")
started=false
web_image="${COMPOSE_PROJECT_NAME}-web-dev:local"

cleanup() {
    local status=$?
    trap - EXIT
    trap '' INT TERM
    if [[ $started == true ]]; then
        if ! "${compose[@]}" down --volumes --remove-orphans; then
            echo "Could not remove test project $COMPOSE_PROJECT_NAME." >&2
            status=1
        fi
        # The daemon owns the private 0700 storage tree. Return only this
        # disposable bind mount to its creator before removing the fixture.
        if [[ -d $fixture/mpcrm-data/storage && ! -w $fixture/mpcrm-data/storage ]]; then
            docker run --rm --network none --user 0:0 --entrypoint sh \
                --mount "type=bind,source=$fixture/mpcrm-data,target=/fixture" \
                "$go_image" -ec 'chown -R "$(stat -c %u:%g /fixture)" /fixture' || status=1
        fi
        local image
        for image in "$go_image" "$web_image"; do
            if docker image inspect "$image" >/dev/null 2>&1; then
                docker image rm "$image" || status=1
            fi
        done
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
cp --parents Dockerfile .dockerignore docker-compose.yaml scripts/dev/test-up.sh \
    mp-backend/internal/api/v1/openapi.json mp-backend/internal/app/testdata/{legacy-v1.zip,quote.json} \
    mp-backend/internal/core/expressions/testdata/filter-cases.json mp-backend/internal/migrations/testdata/cbbaedc_model.json \
    mp-backend/tools/webopenapi/drafts.json "$fixture"
if [[ $fresh_only == false ]]; then
    # Mount the historical transfer fixtures only for the offline test run.
    examples=mp-backend/internal/core/transfer/testdata/legacy-entities
    cp --parents "$examples"/{ExampleProject,ExampleContact,fields/FieldsExample}.json \
        "$examples"/relations/Relation{Project,Tag,Item,Detail,Task}.json "$fixture"
fi
# Copy only build inputs, never a developer's .env, runtime files, binaries or caches.
find deploy/go-dev -type f \( -name '*.sh' -o -name '*.sql' -o -name mpcrm -o -name Caddyfile \) -print0 |
    xargs -0 -r cp --parents -t "$fixture" --
if [[ -e .git ]]; then
    git ls-files -z -- mp-backend/go.mod mp-backend/go.sum \
        ':(glob)mp-backend/cmd/**/*.go' ':(glob)mp-backend/internal/**/*.go' ':(glob)mp-backend/resources/*.go' \
        ':(glob)mp-backend/tools/**/*.go' ':(glob)mp-backend/resources/metadata/**/*.json' |
        xargs -0 -r cp --parents -t "$fixture" --
else
    # The same suite also runs from an extracted source archive.
    cp --parents mp-backend/go.mod mp-backend/go.sum "$fixture"
    find mp-backend/resources/metadata -type f -name '*.json' -print0 | xargs -0 -r cp --parents -t "$fixture" --
    find mp-backend/cmd mp-backend/internal mp-backend/resources mp-backend/tools -type f -name '*.go' -print0 |
        xargs -0 -r cp --parents -t "$fixture" --
fi
cp --parents mp-frontend/{Dockerfile,.dockerignore,package.json,pnpm-lock.yaml,pnpm-workspace.yaml,patches/*.patch,index.html,vite.config.ts,tsconfig.json} "$fixture"
cp --parents mp-packages/fullcalendar-gantt/{.dockerignore,package.json,styles.css,patches/*.patch} "$fixture"
find mp-frontend/src mp-frontend/resources/i18n mp-packages/fullcalendar-gantt/src -type d -name node_modules -prune -o \
    -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.css' -o -name '*.json' \) -print0 |
    xargs -0 -r cp --parents -t "$fixture" --
cd "$fixture"
mkdir -m 0755 mpcrm-data
if [[ $fresh_only == false ]]; then
    # Keep process tests on a different database. Only the disposable full
    # suite adds this initialization step. The fresh path uses the stock SQL.
    printf '\nCREATE DATABASE fixture_process OWNER fixture_user;\n' >>deploy/go-dev/10-crm-owner.sql
    printf 'CREATE DATABASE fixture_sessions OWNER fixture_user;\n' >>deploy/go-dev/10-crm-owner.sql
    mkdir -p mpcrm-data/custom/metadata
fi
mkdir -p mp-frontend/public
printf 'public fixture\n' >mp-frontend/public/probe.txt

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
MP_CRM_HOST=crm.test
# The proxy test uses this external Host and Origin over loopback.
HTTP_TRUSTED_ORIGIN=http://crm.test
ENV
printf 'HTTP_PORT=%s\n' "$http_port" >>.env
"${compose[@]}" config --format json >"$temporary/compose.json"
go_image=$(python3 -I - "$temporary/compose.json" "$COMPOSE_PROJECT_NAME" "$http_port" <<'PY'
import json
import sys
from pathlib import Path

cfg = json.loads(Path(sys.argv[1]).read_text())
project = sys.argv[2]
assert cfg["name"] == project, "unexpected project name"
services = cfg["services"]
assert {"db", "redis", "install", "server", "proxy", "web"} <= services.keys(), "missing required service"
image = services["server"]["image"]
assert image == services["install"]["image"] and image.startswith(project + "-"), "unsafe Go image tag"
assert image not in {services["db"]["image"], services["redis"]["image"]}, "unexpected data service image"
assert services["web"]["image"] == project + "-web-dev:local", "unsafe web image tag"
assert not {"DB_PASSWORD", "REDIS_PASSWORD"} & services["web"].get("environment", {}).keys(), "unexpected web credentials"
for volume in cfg["volumes"].values():
    assert not volume.get("external") and volume["name"].startswith(project + "_"), "shared volume"
for name, target in (("db", 5432), ("redis", 6379), ("proxy", 80)):
    ports = services[name]["ports"]
    assert len(ports) == 1 and ports[0]["target"] == target, f"unexpected {name} ports"
    published = sys.argv[3] if name == "proxy" else "0"
    assert ports[0]["host_ip"] == "127.0.0.1" and str(ports[0].get("published", "0")) == published, "unsafe port"
assert all(not services[name].get("ports") for name in ("server", "install", "web")), "internal HTTP port is published"
assert services["proxy"]["environment"] == {"MP_CRM_HOST": "crm.test"}, "unexpected proxy environment"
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
    if [[ -z $installer ]] || ! exit_code=$(timeout 550 docker wait "$installer") || [[ $exit_code != 0 ]]; then
        "${compose[@]}" logs --tail 150 >&2
        return 1
    fi
    wait_healthy server
    wait_healthy web
    wait_healthy proxy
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

check_connection() {
    server mpcrm --output ndjson "$1" status | python3 -I -c '
import json, sys
result = [json.loads(line) for line in sys.stdin][-1]
assert result["type"] == "result" and result["exitCode"] == 0 and result["data"]["connected"] is True
'
}

seed_data() {
    sql fixture-pg-password -c 'CREATE TABLE container_test (marker text NOT NULL)'
    sql fixture-pg-password -c "INSERT INTO container_test VALUES ('$COMPOSE_PROJECT_NAME')"
    [[ $(redis fixture-redis-password SET container_test "$COMPOSE_PROJECT_NAME") == OK ]] || fail "Redis write failed"
    check_data
}

# Compare private state inside the server. Only checksums leave the container.
installation_state() {
    server sh -ec '
        state=/var/lib/mpcrm
        revision=$(cat /etc/mpcrm-revision)
        for marker in requested serving installed; do
            cmp -s /etc/mpcrm-revision "$state/$marker"
        done
        test "$(ls -A "$state/history")" = "$revision"
        cd "$state/statehome/mpcrm"
        for purpose in filestore webhooks; do
            test "$(stat -c %a:%U "$purpose")" = 700:crm
            test "$(stat -c %a:%U "$purpose/key")" = 600:crm
            grep -Eq "^[0-9a-f]{64}$" "$purpose/key"
        done
        if cmp -s filestore/key webhooks/key; then exit 1; fi
        sha256sum /etc/mpcrm-revision filestore/key webhooks/key sessions/identity metadata/installed /data/mpcrm/storage/.mpcrm-volume
    '
}

check_storage() {
    server mpcrm --output ndjson storage status | python3 -I "$probe" storage
}

# Exercise real first-admin setup, then reuse the same browser session and
# record ID after the project's containers have been removed and recreated.
check_browser() {
    local address
    address=$("${compose[@]}" port proxy 80)
    [[ $address == "127.0.0.1:$http_port" ]] || fail "unexpected proxy listener"
    python3 -I "$probe" "$1" "$address" "$temporary" "$COMPOSE_PROJECT_NAME" crm.test
}

check_install_report() {
    local report="$temporary/install.log"
    "${compose[@]}" logs --no-log-prefix --no-color install >"$report"
    grep -Fq 'Application ready | PID ' "$report" || fail "missing daemon readiness report"
    grep -Fxq 'PostgreSQL is connected.' "$report"
    grep -Fxq 'Redis is connected.' "$report"
    grep -Fxq "Metadata revision: $1" "$report"
    grep -Fxq 'Browser API reached through the proxy (HTTP 401).' "$report"
    grep -Fxq 'Development stack ready.' "$report"
    if grep -Fq -e fixture-pg-password -e fixture-redis-password "$report"; then
        fail "installer printed a service password"
    fi
    cat "$report"
}

# Refuse to adopt a previous project's volumes even if the temporary name
# happens to match. Do this before authorizing cleanup of the project.
volumes=$(docker volume ls --quiet --filter "name=${COMPOSE_PROJECT_NAME}_")
containers=$(docker ps -aq --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME")
[[ -z $volumes && -z $containers ]] || fail "installation test requires a new project"
for image in "$go_image" "$web_image"; do
    if docker image inspect "$image" >/dev/null 2>&1; then
        fail "test image already exists: $image"
    fi
done
started=true
echo "Testing fresh installation in $COMPOSE_PROJECT_NAME on 127.0.0.1:$http_port"
metadata=mpcrm-data/custom/metadata.json
if [[ $fresh_only == false ]]; then
    printf '{"revision":1}\n' >"$metadata"
fi
launch --build
check_services
data_identity=$(data_processes)
as_crm() { "${compose[@]}" exec -T --user crm server "$@"; }
as_crm test -w /var/lib/mpcrm/statehome/mpcrm/metadata || fail "metadata marker directory is not writable by the daemon"
[[ $(server stat -c %a:%U /data/mpcrm/storage) == 700:crm ]] || fail "local storage must be private to crm"
config_root=/data/mpcrm/custom
container_group=$(server stat -c %g /data/mpcrm)
for directory in "$config_root" "$config_root/metadata" "$config_root/metadata/definition"; do
    [[ $(server stat -c '%a:%g' "$directory") == "2755:$container_group" ]] ||
        fail "incorrect host group or permissions on $directory"
    as_crm sh -ec 'test -r "$1" && test -x "$1" && test ! -w "$1"' sh "$directory" ||
        fail "unexpected daemon access to $directory"
done
for directory in "$config_root/metadata/definition/objects" "$config_root/metadata/definition/catalogs" "$config_root/metadata/acl" "$config_root/metadata/acl/objects" "$config_root/metadata/acl/admin" "$config_root/metadata/acl/files"; do
    [[ $(server stat -c '%a:%u:%g' "$directory") == "2770:$(as_crm id -u):$container_group" ]] ||
        fail "$directory must be writable by crm and the host group"
done
revision=$(as_crm mpcrm metadata status)
saved=$(as_crm mpcrm metadata save "$revision" '{"ContainerSave":{"fields":{"name":{"type":"short_text"}}}}')
[[ $saved != "$revision" && $(as_crm mpcrm metadata status) == "$saved" ]] ||
    fail "explicit object Save did not publish its revision"
saved_object=mpcrm-data/custom/metadata/definition/objects/ContainerSave.json
[[ -w $saved_object && $(stat -c %g "$saved_object") == "$(stat -c %g mpcrm-data)" ]] ||
    fail "host group cannot edit a saved object document"
if [[ $fresh_only == true ]]; then
    check_install_report "$revision"
    [[ $(grep -Fxc 'Applying installation migrations through mpcrm migrate --start.' "$temporary/install.log") == 1 ]] || fail "expected one migration through the CLI"
    grep -Eq '^files  primary=.*healthy, reachable=true' "$temporary/install.log"
    first_identity=$(identity)
    first_image=$server_image
    first_state=$(installation_state)
    check_connection postgres
    check_connection redis
    check_storage
    check_browser setup
    seed_data

    echo "Testing idempotent startup of the running revision"
    launch --no-build
    check_services
    [[ $(identity) == "$first_identity" ]] || fail "repeated startup replaced the daemon"
    check_data_processes

    echo "Testing a cold restart with the same revision and volumes"
    "${compose[@]}" down
    launch --no-build
    check_services
    check_install_report "$saved"
    if grep -Fq 'mpcrm migrate --start' "$temporary/install.log"; then
        fail "unexpected migration on restart"
    fi
    restarted_identity=$(identity)
    [[ ${restarted_identity% *} != "${first_identity% *}" ]] || fail "daemon identity was not renewed"
    restarted_state=$(installation_state)
    [[ $server_image == "$first_image" && $restarted_state == "$first_state" ]] ||
        fail "installed revision, keys or storage identity changed"
    [[ -s $saved_object && $(as_crm mpcrm metadata status) == "$saved" ]] || fail "metadata revision was lost"
    check_data
    check_storage
    check_browser restart

    echo "Checking that the installer respects manual maintenance"
    before_pause=$(identity)
    server mpcrm maintenance enter
    bash scripts/dev/test-up.sh --no-build install
    installer=$("${compose[@]}" ps -aq install)
    [[ $(timeout 30 docker wait "$installer") == 1 ]] || fail "installer accepted a paused server"
    "${compose[@]}" logs --no-log-prefix --no-color install >"$temporary/install-paused.log"
    grep -Fq 'The installer cannot resume the application.' "$temporary/install-paused.log"
    [[ $(server mpcrm --output ndjson status | python3 -I "$probe" status) == maintenance ]] || fail "installer lifted maintenance"
    server mpcrm maintenance leave
    [[ $(identity) == "$before_pause" ]] || fail "maintenance replaced the daemon"
    check_browser restart
    echo "Go fresh installation and restart checks passed."
    exit 0
fi
[[ $(as_crm cat /data/mpcrm/custom/metadata.json) == '{"revision":1}' ]] || fail "server cannot read host metadata"
printf '{"revision":2}\n' >"$metadata"

# Install is a one-shot service. Exercise its configured mount with a disposable
# process rather than generating a fictitious migration during normal startup.
"${compose[@]}" run --rm --no-deps -T --entrypoint sh install -ec '
    umask 0007
    echo forward > /data/mpcrm/installer/test-plan
    echo reverse > /data/mpcrm/installer/test-rollback
'
# Check both the host-editable compatibility directories and the active
# private file store. Only the daemon needs access to the latter.
as_crm sh -ec '
    umask 0007
    echo upload > /data/mpcrm/files/test-file
    echo archive > /data/mpcrm/backups/test-backup
    umask 0077
    mkdir -p "$STORAGE_DIR/files" "$STORAGE_DIR/backups"
    echo upload > "$STORAGE_DIR/files/test-file"
    echo archive > "$STORAGE_DIR/backups/test-backup"
'
for file in installer/test-plan installer/test-rollback files/test-file backups/test-backup; do
    [[ -w mpcrm-data/$file ]] || fail "host cannot edit $file"
done
check_custom() {
    [[ $(as_crm cat /data/mpcrm/custom/metadata.json) == '{"revision":2}' ]] || fail "metadata edit not visible"
    [[ $(cat mpcrm-data/installer/test-plan) == forward && $(cat mpcrm-data/installer/test-rollback) == reverse ]] || fail "installer artifacts changed"
    [[ $(cat mpcrm-data/files/test-file) == upload && $(cat mpcrm-data/backups/test-backup) == archive ]] || fail "host-accessible artifacts changed"
    as_crm sh -ec '
        test "$(cat "$STORAGE_DIR/files/test-file")" = upload
        test "$(cat "$STORAGE_DIR/backups/test-backup")" = archive
    ' || fail "file service storage changed"
}
check_custom
# The project-specific Go image must support offline builds as its application user.
docker run --rm --network none --user crm --entrypoint sh \
    --mount "type=bind,source=$fixture/$examples,target=/workspace/$examples,readonly" "$server_image" -ec '
    go version
    test ! -f .env
    export GOPROXY=off
    go mod download
    go mod verify
    go test -mod=readonly ./...
'
# Process and session tests use independent databases and run outside the
# serving daemon's port namespace. Session tests share a notification channel.
"${compose[@]}" run --rm --no-deps -T --user crm --entrypoint sh server -ec '
    export GOPROXY=off
    DB_NAME=fixture_process go test -count=1 -mod=readonly ./cmd -services
    DB_NAME=fixture_sessions MPCRM_TEST_SESSION_STORAGE=1 go test -p 1 -count=1 -mod=readonly ./internal/app ./internal/postgres ./internal/redis
'
address=$("${compose[@]}" port proxy 80)
python3 -I - "$address" <<'PYTHON'
import http.client
import json
import sys
from pathlib import Path

host, port = sys.argv[1].rsplit(":", 1)
assert host == "127.0.0.1"

def request(path, expected, method="GET", hostname="crm.test", headers=None):
    connection = http.client.HTTPConnection(host, int(port), timeout=5)
    try:
        connection.request(method, path, headers={"Host": f"{hostname}:{port}", "Accept": "text/html", **(headers or {})})
        response = connection.getresponse()
        assert response.status == expected, (method, path, response.status)
        return response.read()
    finally:
        connection.close()

for path in ("/", "/client-side-route"):
    assert b"/@vite/client" in request(path, 200), f"missing Vite entry point at {path}"
assert request("/probe.txt", 200) == b"public fixture\n"
Path("mp-frontend/public/probe.txt").write_bytes(b"edited fixture\n")
assert request("/probe.txt", 200) == b"edited fixture\n", "host edit not visible through Caddy"
request("/probe.txt", 421, hostname="other.test")
for path in ("/api", "/api/missing"):
    assert request(path, 404) == b"404 page not found\n"
request("/command", 404, method="POST")
request("/api/v1", 401, headers={"Cookie": "mpcrm-session=irrelevant"})
request("/api/v1", 401, headers={"Authorization": "Bearer unavailable"})
request("/api/web/iam/session", 401, headers={"Authorization": "Bearer unavailable"})
assert json.loads(request("/api/web/iam/auth", 200)) == {"state": "setup_required"}
trusted_headers = {"Host": "crm.test", "Origin": "http://crm.test"}
# The public proxy must replace an inbound address chain before IAM reads it.
challenge = json.loads(request("/api/web/iam/login/challenge", 200, method="POST",
                               headers={**trusted_headers, "X-Forwarded-For": "192.0.2.17, 198.51.100.27"}))
assert challenge.get("csrfToken"), "login challenge did not issue a CSRF token"
request("/api/web/iam/login/challenge", 403, method="POST", headers={"Origin": "https://foreign.test"})
request("/api/v1/iam/login", 404, method="POST")
request("/api/v1/iam/register", 404, method="POST")
assert json.loads(request("/api/web/iam/register", 200)) == {"firstAdminAvailable": True}
request("/api/web/admin/metadata", 401)
request("/api/web/iam/register", 403, method="POST", headers={"Origin": "https://foreign.test"})
PYTHON

# Status runs a fresh authenticated probe. An outage must not replay a cached
# success, and the same running daemon must recover when the service returns.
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
seed_data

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
