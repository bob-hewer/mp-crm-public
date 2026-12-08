#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
temporary=$(mktemp -d)
trap 'rm -rf -- "$temporary"' EXIT
cat > "$temporary/.env" <<'ENV'
MP_CRM_IMAGE=registry.example.test/mp-crm
MP_CRM_IMAGE_TAG=alpha
MP_CRM_URL=http://localhost:3200
DB_PASSWORD=test-owner-only
ENV

# Resolve each launcher's exact Compose configuration with the real CLI and
# intercept only daemon operations so this check needs no running services.
export CRM_TEST_DOCKER=$(command -v docker)
cat > "$temporary/docker" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
if [[ $1 == build ]]; then
  if [[ -v CRM_TEST_BUILD_STATUS ]]; then printf 'build\n'; fi
  exit "${CRM_TEST_BUILD_STATUS:-0}"
fi
if [[ -n ${CRM_TEST_INSTALLED_CONTAINER:-} ]]; then
  if [[ $1 == image && $2 == inspect ]]; then
    printf 'sha256:%064d\n' 1
    exit
  fi
  if [[ $1 == inspect && $2 == --type && $3 == container ]]; then
    cat "$CRM_TEST_INSTALLED_CONTAINER"
    exit
  fi
fi
args=("$@")
for index in "${!args[@]}"; do
  if [[ -n ${CRM_TEST_INSTALLED_CONTAINER:-} ]]; then
    case ${args[index]} in
      ps)
        [[ ${args[*]:index+1} == '-a -q app' ]]
        printf '%064d\n' 1
        exit
        ;;
      pull)
        printf 'pull %s\n' "${args[*]:index+1}"
        exit
        ;;
    esac
  fi
  if [[ ${args[index]} == stop ]]; then
    printf 'stop %s\n' "${args[*]:index+1}"
    exit
  fi
  if [[ ${args[index]} == up ]]; then
    "${CRM_TEST_DOCKER:?}" "${args[@]:0:index}" config --format json |
      python3 -c '
import json, sys

ports = json.load(sys.stdin)["services"]["app"].get("ports", [])
assert not ports or all(port["host_ip"] == "127.0.0.1" for port in ports)
print("api-published" if ports else "api-private")
'
    printf 'start %s\n' "${args[*]:index+1}"
    exit
  fi
  if [[ ${args[index]} == config ]]; then exec "${CRM_TEST_DOCKER:?}" "$@"; fi
done
printf 'Unexpected Docker operation: %s\n' "$*" >&2
exit 1
SH
chmod +x "$temporary/docker"
export PATH="$temporary:$PATH"

project="launcher-contract-${temporary##*.}"
project=${project,,}
trap 'rm -f -- "$root/.runtime/compose-$project.lock" "$root/.runtime/initialize-$project"; rm -rf -- "$temporary"' EXIT
launcher=(bash "$root/deploy/crm.sh" --env-file "$temporary/.env" --project-name "$project" --development)

# Resolve the public settings without starting any containers.
MP_CRM_IMAGE=registry.example.test/crm MP_CRM_IMAGE_TAG=0.1.0-alpha.3 \
  MP_CRM_URL=https://crm.example.test DB_HOST=postgres.example.test DB_PORT=5440 DB_NAME=crm_records \
  REDIS_HOST=redis.example.test REDIS_PORT=6380 REDIS_PASSWORD=test-only \
  S3_ENDPOINT=https://objects.example.test S3_BUCKET=crm-files S3_REGION=test-region S3_ACCESS_KEY=test-access S3_SECRET_KEY=test-secret \
  docker compose -p "$project" --env-file "$temporary/.env" -f "$root/compose.yaml" \
  -f "$root/compose.external-postgres.yaml" --profile tools config --format json |
  python3 -c '
import json, sys

services = json.load(sys.stdin)["services"]
for name in ("app", "install", "worker", "web"):
    assert services[name]["image"] == "registry.example.test/crm:0.1.0-alpha.3", name
for name in ("app", "install", "worker"):
    env = services[name]["environment"]
    assert env["MP_CRM_AUTH_WEB_ORIGIN"] == "https://crm.example.test", name
    assert env["MP_CRM_DATABASE_HOST"] == "postgres.example.test", name
    assert env["MP_CRM_DATABASE_PORT"] == "5440", name
    assert env["MP_CRM_DATABASE_NAME"] == "crm_records", name
tools = services["db-tools"]["environment"]
assert (tools["PGHOST"], tools["PGPORT"], tools["PGDATABASE"]) == ("postgres.example.test", "5440", "crm_records")
app = services["app"]["environment"]
assert app["MP_CRM_CACHE_REDIS_HOST"] == "redis.example.test"
assert app["MP_CRM_CACHE_REDIS_PORT"] == "6380"
assert app["MP_CRM_CACHE_REDIS_PASSWORD"] == "test-only"
assert app["MP_CRM_S3_ENDPOINT"] == "https://objects.example.test"
assert app["MP_CRM_S3_BUCKET"] == "crm-files"
assert app["MP_CRM_S3_REGION"] == "test-region"
assert app["MP_CRM_S3_ACCESS_KEY"] == "test-access"
assert app["MP_CRM_S3_SECRET_KEY"] == "test-secret"
'

if MP_CRM_IMAGE=registry.example.test/crm MP_CRM_IMAGE_TAG= \
  docker compose -p "$project" --env-file "$temporary/.env" -f "$root/compose.yaml" \
  config --quiet > "$temporary/image-tag-error" 2>&1; then
  printf '%s\n' 'Compose accepted an explicit empty image tag' >&2
  exit 1
fi
grep -Fq 'Set MP_CRM_IMAGE_TAG' "$temporary/image-tag-error"

MP_CRM_IMAGE=registry.example.test/crm MP_CRM_IMAGE_TAG= \
  "${launcher[@]}" compose config --format json | python3 -c '
import json, sys

services = json.load(sys.stdin)["services"]
assert services["app"]["image"] == services["vite"]["image"] == sys.argv[1] + "-development:local"
' "$project"

REDIS_HOST=redis REDIS_PORT=6380 REDIS_PASSWORD=test-only \
  "${launcher[@]}" --cache compose config --format json | python3 -c '
import json, sys

services = json.load(sys.stdin)["services"]
redis = services["redis"]["environment"]
app = services["app"]["environment"]
assert app["MP_CRM_CACHE_REDIS_URL"] == ""
assert app["MP_CRM_CACHE_REDIS_HOST"] == "redis"
assert app["MP_CRM_CACHE_REDIS_PORT"] == redis["REDIS_PORT"] == "6380"
assert app["MP_CRM_CACHE_REDIS_PASSWORD"] == redis["REDIS_PASSWORD"] == "test-only"
'

standard=$("${launcher[@]}" start)
[[ $standard == *'api-private'* && $standard != *'api-published'* ]]
[[ " $standard " == *' vite '* ]]
[[ " $standard " == *' --force-recreate web worker app install vite '* ]]

if grep -Eq '^start .*--force-recreate (db|redis)$' <<< "$standard"; then
  echo 'Development startup forced recreation of a database service' >&2
  exit 1
fi

# Reload uses the existing development project and never invokes backup operations.
reloaded=$(CRM_TEST_BUILD_STATUS=0 "${launcher[@]}" reload)
[[ $reloaded == build$'\n''stop web worker app install vite'$'\n'* ]]
[[ " $reloaded " == *' --force-recreate web worker app install vite '* ]]

status=0
failed_reload=$(CRM_TEST_BUILD_STATUS=19 "${launcher[@]}" reload) || status=$?
[[ $status == 19 && $failed_reload == build ]]

diagnostic=$("${launcher[@]}" --override "$root/compose.local.yaml" start)
[[ $diagnostic == *'api-published'* && $diagnostic != *'api-private'* ]]

# Derive only the Docker inspect fields needed for the installed container.
installed_container() {
  "$@" compose config --format json | python3 -c '
import json, sys

config = json.load(sys.stdin)
app = config["services"]["app"]
print(json.dumps({
    "Config": {"Env": [f"{key}={value}" for key, value in app["environment"].items()]},
    "Mounts": [
        {"Destination": mount["target"], "Type": "volume", "Name": config["volumes"][mount["source"]]["name"]}
        for mount in app["volumes"]
    ],
}))
'
}

# Configuring S3 must not make an update depend on a backup hook.
production=(bash "$root/deploy/crm.sh" --env-file "$temporary/.env" --project-name "$project")
export MP_CRM_S3_BUCKET=launcher-test
export CRM_TEST_INSTALLED_CONTAINER="$temporary/installed-app.json"
installed_container "${production[@]}" > "$CRM_TEST_INSTALLED_CONTAINER"
updated=$("${production[@]}" update)
[[ $updated == 'pull app'$'\n''stop web worker app install'$'\n'* ]]
[[ " $updated " == *' web worker app install '* ]]

# The same storage check must reject a changed target before stopping any service.
status=0
mismatched_update=$(MP_CRM_S3_BUCKET=different "${production[@]}" --local-image update 2>"$temporary/update-error") || status=$?
[[ $status == 1 && -z $mismatched_update ]]
[[ $(<"$temporary/update-error") == *'existing database and storage settings'* ]]

# Resolve a relocated, source-free bundle through the same public launcher path
# used after an atomic update. An ambient image override cannot replace its pin.
instance="$temporary/new-instance"
kit="$instance/.runtime/releases/v1"
mkdir -p "$kit/deploy"
cp "$root"/{compose.yaml,compose.https.yaml,compose.external-postgres.yaml,compose.external-proxy.yaml,compose.external-data.yaml,LICENSE} "$kit"
cp "$root/deploy/crm.sh" "$kit/deploy"
pinned="ghcr.io/example/mp-crm@sha256:$(printf '%064d' 1)"
printf '{"version":"1.0.0","image":"%s"}\n' "$pinned" > "$kit/deploy/release.json"
bash "$kit/deploy/crm.sh" link-release "$instance"
cp "$temporary/.env" "$instance/.env"
printf '%s\n' --cache > "$instance/.crm-options"
mv -- "$instance" "$temporary/relocated"
instance="$temporary/relocated"
kit=$(realpath -e "$instance/.runtime/current-release")
MP_CRM_IMAGE=other MP_CRM_IMAGE_TAG=local bash "$instance/deploy/crm.sh" compose config --format json |
  python3 -c 'import json,sys; s=json.load(sys.stdin)["services"]; assert s["app"]["image"]==sys.argv[1] and "redis" in s' "$pinned"
printf '%s\n' '--cache; echo invalid' > "$instance/.crm-options"
if bash "$instance/deploy/crm.sh" compose config --quiet >/dev/null 2>&1; then
  echo 'Launcher accepted an unknown persistent option' >&2
  exit 1
fi
# Staging a managed release must use the same path without a backup.
: > "$instance/.crm-options"
cat > "$kit/deploy/release.py" <<'PYTHON'
import json, shutil, sys
from pathlib import Path

assert sys.argv[1:3] == ["unpack", "1.1.0"]
shutil.copytree(sys.argv[3], sys.argv[4], dirs_exist_ok=True)
print(json.loads((Path(sys.argv[4]) / "deploy/release.json").read_text())["image"])
PYTHON
release_assets="$temporary/release-assets"
mkdir -p "$release_assets/deploy"
cp "$kit"/compose*.yaml "$release_assets"
cp "$root/deploy/crm.sh" "$release_assets/deploy"
printf '{"version":"1.1.0","image":"%s"}\n' "ghcr.io/example/mp-crm@sha256:$(printf '%064d' 2)" > "$release_assets/deploy/release.json"
installed_container bash "$instance/deploy/crm.sh" > "$CRM_TEST_INSTALLED_CONTAINER"
managed_update=$(bash "$instance/deploy/crm.sh" --release 1.1.0 --release-assets "$release_assets" --local-image update)
[[ $managed_update == 'stop web worker app install'$'\n'* ]]
[[ " $managed_update " == *' web worker app install '* ]]
cmp "$instance/deploy/release.json" "$release_assets/deploy/release.json"

# A command that opened the previous launcher before an update must run the
# next version's code once its lock becomes available.
exec 8>"$instance/.runtime/release.lock"
flock -x 8
(
  exec 8>&-
  : > "$temporary/wait-ready"
  exec bash "$instance/deploy/crm.sh" status
) > "$temporary/wait-result" &
waiter=$!
for ((i=0;i<200;i++)); do
  [[ -f $temporary/wait-ready && /proc/$waiter/fd/8 -ef "$instance/.runtime/release.lock" ]] && break
  sleep 0.025
done
[[ -f $temporary/wait-ready && /proc/$waiter/fd/8 -ef "$instance/.runtime/release.lock" ]]
mkdir -p "$instance/.runtime/releases/v2/deploy"
printf '#!/usr/bin/env bash\nprintf "updated launcher\\n"\n' > "$instance/.runtime/releases/v2/deploy/crm.sh"
ln -s releases/v2 "$instance/.runtime/next-release"
mv -Tf "$instance/.runtime/next-release" "$instance/.runtime/current-release"
flock -u 8
wait "$waiter"
[[ $(<"$temporary/wait-result") == 'updated launcher' ]]
printf 'Development routing and installed release launcher passed.\n'
