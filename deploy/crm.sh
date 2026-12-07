#!/usr/bin/env bash
set +x
set -Eeuo pipefail
umask 077

fail() { printf '%s\n' "$*" >&2; exit 2; }
usage() {
  cat <<'HELP'
Usage: bash deploy/crm.sh [options] COMMAND [directory]
Options:
  --env-file FILE         Compose variable file (default: repository .env)
  --project-name NAME     Override COMPOSE_PROJECT_NAME
  --development          Build the checkout and serve the frontend with Vite
  --external-postgres    Use the configured external PostgreSQL cluster
  --cache                Start the bundled Redis cache
  --publish-postgres     Publish the bundled development database on loopback
  --override FILE        Append a Compose overlay (compose.local.yaml publishes the diagnostic API port)
  --https                 Publish the built-in Caddy TLS listener
  --external-proxy-network Connect web to an existing Docker proxy network
  --external-data-network  Connect database and cache clients to an existing Docker network
  --release VERSION       Upgrade a managed installation to an exact release
  --release-assets DIR    Read release assets from a local directory
  --storage-hook FILE     Executable provider snapshot hook for an S3 instance
  --local-image          Use an already loaded image for update
Commands: initialize EMAIL [USERNAME DISPLAY_NAME], start, stop, status, diagnose, check-services, reload, update, backup, verify, restore
  initialize reads one administrator password line on stdin.
  compose ARGS... runs Docker Compose with the instance settings.
  reload and update require a backup directory; reload builds the checkout.
  backup stops the application and leaves it stopped.
  restore requires a fresh project and the original application image.
HELP
}

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# Publish the entire release as one unit. Relative links survive relocation.
if [[ ${1:-} == link-release ]]; then
  [[ $# == 2 ]] || fail 'link-release requires an instance directory'
  instance=$(realpath -e -- "$2")
  [[ $(dirname "$root") == "$instance/.runtime/releases" && -f $root/deploy/release.json ]] || fail 'Expected a staged release below the instance'
  for item in deploy compose.yaml compose.https.yaml compose.external-postgres.yaml compose.external-proxy.yaml compose.external-data.yaml LICENSE; do
    [[ -e $root/$item && ! -e $instance/$item && ! -L $instance/$item ]] || fail "Missing release file or occupied destination: $item"
  done
  ln -s -- "releases/$(basename "$root")" "$instance/.runtime/current-release"
  for item in deploy compose.yaml compose.https.yaml compose.external-postgres.yaml compose.external-proxy.yaml compose.external-data.yaml LICENSE; do
    ln -s -- ".runtime/current-release/$item" "$instance/$item"
  done
  exit
fi
# Do not follow the public deploy symlink when determining the instance root.
instance=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -L)
managed=false
if [[ -L $instance/.runtime/current-release ]]; then
  managed=true
  root=$(realpath -e -- "$instance")
  # Serialize manifest resolution, updates, and migration across all launchers.
  # A release update passes the same open lock to its successor on exec.
  if [[ ! /proc/$$/fd/8 -ef "$root/.runtime/release.lock" ]]; then
    exec 8>"$root/.runtime/release.lock"
    flock -w 120 8 || fail 'Another release operation is still running'
    # Bash opened the public launcher before waiting. Reopen it under the
    # lock so its implementation, Compose files and image all match.
    exec bash "$root/deploy/crm.sh" "$@"
  fi
  flock -w 120 8 || fail 'Another release operation is still running'
  pinned_image() { python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["image"])' "$1/deploy/release.json"; }
  export MP_CRM_IMAGE
  MP_CRM_IMAGE=$(pinned_image "$root")
fi
env_file="$root/.env"
development=false
external_postgres=false
local_cache=false
https=false
external_proxy_network=false
external_data_network=false
release_version=
release_assets=
storage_hook=
publish_postgres=false
local_image=false
overrides=()
explicit_options=()
project_override=
if [[ -f $root/.crm-options ]]; then
  options=()
  while IFS= read -r option || [[ -n $option ]]; do
    case $option in
      --development|--external-postgres|--cache|--https|--publish-postgres|--external-proxy-network|--external-data-network) options+=("$option") ;;
      '') ;;
      *) fail 'Unrecognized installed option in .crm-options' ;;
    esac
  done < "$root/.crm-options"
  set -- "${options[@]}" "$@"
fi
while [[ ${1:-} == --* ]]; do
  case $1 in
    --env-file) env_file=${2:?Missing env file}; shift ;;
    --project-name) project_override=${2:?Missing project name}; shift ;;
    --development) development=true ;;
    --external-postgres) external_postgres=true ;;
    --cache) local_cache=true ;;
    --publish-postgres) publish_postgres=true ;;
    --https) https=true ;;
    --external-proxy-network) external_proxy_network=true ;;
    --external-data-network) external_data_network=true ;;
    --release) release_version=${2:?Missing release version}; shift ;;
    --release-assets) release_assets=${2:?Missing asset directory}; shift ;;
    --local-image) local_image=true ;;
    --storage-hook)
      storage_hook=$(realpath -e -- "${2:?Missing provider snapshot hook}")
      [[ -f $storage_hook && -x $storage_hook ]] || fail 'Storage hook must be an executable regular file'
      shift ;;
    --override)
      overlay=$(realpath -e -- "${2:?Missing overlay file}")
      explicit_options+=(--override "$overlay")
      overrides+=(-f "$overlay"); shift ;;

    --help) usage; exit 0 ;;
    *) fail "Unknown option: $1" ;;
  esac
  shift
done
command=${1:-}
backup_path=${2:-}
case $command in
  compose) shift; (( $# )) || fail 'Expected Docker Compose arguments' ;;
  initialize) (( $# == 2 || $# == 4 )) || fail 'Expected EMAIL [USERNAME DISPLAY_NAME] and password on stdin' ;;
  start|stop|status|diagnose|check-services) (( $# == 1 )) || fail 'Unexpected arguments' ;;
  reload|update|backup|verify|restore) (( $# == 2 )) || fail 'A backup directory is required' ;;
  *) usage >&2; exit 2 ;;
esac
if [[ -n $release_assets && -z $release_version ]]; then fail '--release-assets requires --release'; fi
if [[ -n $release_version && ( $command != update || $managed != true ) ]]; then fail '--release requires an image installation and the update command'; fi
if $local_image && [[ $command != update ]]; then fail '--local-image is an update option'; fi

verify_snapshot() (
  cd -- "$1"
  for file in settings.env snapshot.meta database.dump configuration.tar.gz files.tar.gz SHA256SUMS; do
    [[ -f $file && ! -L $file ]] || fail "Missing regular backup file: $file"
  done
  local format expected actual
  local files=(configuration.tar.gz database.dump files.tar.gz settings.env snapshot.meta)
  format=$(sed -n 's/^format=//p' snapshot.meta)
  case $format in
    1) [[ ! -e storage.json && ! -L storage.json ]] || fail 'Unexpected storage record for disk backup' ;;
    2)
      [[ -n $storage_hook ]] || fail 'Provide --storage-hook to verify the provider snapshot'
      [[ -f storage.json && ! -L storage.json ]] || fail 'Missing S3 snapshot record'
      files+=(storage.json) ;;
    *) fail 'Unsupported backup format' ;;
  esac
  # The manifest may only address the expected files within this directory.
  expected=$(printf '%s\n' "${files[@]}" | LC_ALL=C sort)
  actual=$(sed -n 's/^[0-9a-f]\{64\}  //p' SHA256SUMS | LC_ALL=C sort)
  [[ $actual == "$expected" && $(wc -l < SHA256SUMS) == "${#files[@]}" ]] || fail 'Unexpected checksum inventory'
  sha256sum --check --strict --status SHA256SUMS || fail 'Backup checksum mismatch'
  if [[ $format == 2 ]]; then
    python3 "$root/deploy/storage_snapshot.py" verify "$storage_hook" storage.json
  fi
)
if [[ $command == verify ]]; then
  verify_snapshot "$backup_path"
  printf 'Backup verified: %s\n' "$backup_path"
  exit
fi

[[ -f $env_file ]] || fail "Create and configure the environment file: $env_file"
env_file=$(realpath -e -- "$env_file")
compose=(docker compose --project-directory "$root" --env-file "$env_file" -f "$root/compose.yaml")
if [[ -n $project_override ]]; then compose+=(--project-name "$project_override"); fi
if $https && $external_proxy_network; then
  fail 'Select either built-in HTTPS or an external proxy network'
fi
if $https; then compose+=(-f "$root/compose.https.yaml"); fi
if $external_proxy_network; then compose+=(-f "$root/compose.external-proxy.yaml"); fi
if $external_data_network; then compose+=(-f "$root/compose.external-data.yaml"); fi
if $development; then compose+=(-f "$root/compose.development.yaml"); fi
if $external_postgres; then compose+=(-f "$root/compose.external-postgres.yaml"); fi
if $publish_postgres; then
  if ! $development || $external_postgres; then fail 'PostgreSQL port publishing requires the bundled development database'; fi
  compose+=(-f "$root/compose.database-port.yaml")
fi
compose+=("${overrides[@]}")

setting() {
  python3 -c 'import json, sys; data = json.load(sys.stdin); node = data
for key in sys.argv[1:]: node = node.get(key, {})
if isinstance(node, (str, int)): print(node)' "$@" <<< "$configuration"
}
check_image_pin() {
  python3 -c '
import json, sys
services = json.load(sys.stdin)["services"]
if any(services[name]["image"] != sys.argv[1] for name in ("app", "publisher", "worker", "restore", "install", "web")):
    raise SystemExit("Managed services must all use the image from the active release manifest")
' "$1" <<< "$2"
}
if $local_cache; then compose+=(--profile cache); fi
configuration=$("${compose[@]}" --profile tools config --format json)
if $managed; then
  ! $development || fail 'Development mode requires a source checkout'
  check_image_pin "$MP_CRM_IMAGE" "$configuration"
fi
project=$(setting name)
[[ $project =~ ^[a-z0-9][a-z0-9_-]*$ ]] || fail 'Invalid Compose project name'
database_host=$(setting services app environment MP_CRM_DATABASE_HOST)
if $external_postgres; then
  [[ -n $database_host && $database_host != db && $database_host != "$project-internal-db" ]] || fail 'Set MP_CRM_DATABASE_HOST to the external PostgreSQL host'
else
  bundled_pg_port=$(setting services db environment PGPORT)
  [[ ( $database_host == db || $database_host == "$project-internal-db" ) && $(setting services app environment MP_CRM_DATABASE_PORT) == "${bundled_pg_port:-5432}" ]] || fail 'Select --external-postgres for a custom PostgreSQL endpoint'
fi
check_database_configuration() {
  python3 -c '
import json
import sys

services = json.load(sys.stdin)["services"]
application = services["app"]["environment"]
tools = services["db-tools"]["environment"]
names = {"HOST": "PGHOST", "PORT": "PGPORT", "NAME": "PGDATABASE"}
for endpoint, variable in names.items():
    runtime_key = "MP_CRM_DATABASE_" + endpoint
    if application[runtime_key] != tools[variable]:
        raise SystemExit("The PostgreSQL tools must use the application database endpoint")
    for service in ("install", "publisher", "restore", "worker"):
        if services[service]["environment"][runtime_key] != application[runtime_key]:
            raise SystemExit("The installer and runtime services must use the same PostgreSQL endpoint")
for variable in ("PGSSLMODE", "PGSSLROOTCERT"):
    if application.get(variable) != tools.get(variable):
        raise SystemExit("The PostgreSQL tools must use the application database TLS settings")
' <<< "$1"
}
case $command in
  initialize|backup|reload|update|restore) check_database_configuration "$configuration" ;;
esac
cache_url=$(setting services app environment MP_CRM_CACHE_REDIS_URL)
if $local_cache; then
  bundled_redis_port=$(setting services redis environment REDIS_PORT)
  bundled_cache_url="redis://redis:${bundled_redis_port:-6379}/0"
  private_cache_url="redis://$project-internal-redis:${bundled_redis_port:-6379}/0"
  [[ -z $cache_url || $cache_url == "$bundled_cache_url" || $cache_url == "$private_cache_url" ]] || fail 'Choose either the bundled cache or an external Redis URL'
  export MP_CRM_CACHE_REDIS_URL="${cache_url:-$bundled_cache_url}"
elif [[ $cache_url == redis://redis:* ]] && ! $external_data_network; then
  fail 'Select --cache to start the bundled Redis service'
fi
if $development; then
  # Separate per-project tags protect parallel checkouts. Build before stopping writers.
  export MP_CRM_IMAGE="$project-development:local"
  configuration=$("${compose[@]}" --profile tools config --format json)
fi

if [[ $command == compose ]]; then exec "${compose[@]}" "$@"; fi
check_services() {
  # Use the selected release's settings and storage adapter inside its runtime network.
  "${compose[@]}" exec -T app python - <<'PYTHON'
import asyncio
import sys
import httpx
import redis
from mp_crm.core.config import load_settings
from mp_crm.files.storage import BlobStorage

async def main():
    settings = load_settings()
    url = settings.cache_redis_url.get_secret_value()
    if url:
        try:
            with redis.Redis.from_url(url, socket_timeout=5, socket_connect_timeout=5) as cache:
                cache.ping()
        except (ValueError, redis.RedisError, OSError):
            sys.exit("Configured Redis is unreachable or refused authentication")
    if settings.s3_bucket:
        async with httpx.AsyncClient(timeout=10) as client:
            if not await BlobStorage(settings, client).probe():
                sys.exit("Cannot access the configured S3 bucket with the runtime credentials")

asyncio.run(main())
PYTHON
}
if [[ $command == check-services ]]; then check_services; exit; fi
if [[ $command == diagnose ]]; then
  "${compose[@]}" ps -a
  check_services
  origin=$(setting services app environment MP_CRM_AUTH_WEB_ORIGIN)
  trust=()
  if $https && python3 -c '
import ipaddress, sys
from urllib.parse import urlsplit
origin = urlsplit(sys.argv[1])
host = origin.hostname or ""
try: local = ipaddress.ip_address(host).is_loopback
except ValueError: local = host == "localhost" or host.endswith(".localhost")
sys.exit(0 if local and origin.scheme == "https" else 1)
' "$origin"; then
    ca="$root/.runtime/caddy-root.crt"
    if [[ ! -s $ca ]]; then
      ca=$(mktemp)
      trap 'rm -f -- "$ca"' EXIT
      "${compose[@]}" exec -T web cat /data/caddy/pki/authorities/local/root.crt > "$ca"
    fi
    trust=(--cacert "$ca")
  fi
  for endpoint in /__client_health /api/health/ready; do
    curl -fsS "${trust[@]}" --max-time 10 --output /dev/null -- "$origin$endpoint" || fail "Health check failed: $origin$endpoint"
    printf 'Ready: %s%s\n' "$origin" "$endpoint"
  done
  exit
fi
if [[ $command == status ]]; then
  "${compose[@]}" ps -a
  exit
fi
mkdir -p -m 0700 -- "$root/.runtime"
exec 9>"$root/.runtime/compose-$project.lock"
flock -w 120 9
writers=(web worker app publisher restore install)
if $development; then writers+=(vite); fi
wait_args=(-d --wait --wait-timeout 240)

start_dependencies() {
  if ! $external_postgres; then "${compose[@]}" up "${wait_args[@]}" db; fi
  if $local_cache; then "${compose[@]}" up "${wait_args[@]}" redis; fi
}
start_application() {
  start_dependencies
  if $development; then
    # Compose may reuse a container whose platform manifest is unchanged,
    # even when rebuilding has replaced its top-level image identity.
    "${compose[@]}" up "${wait_args[@]}" --force-recreate "${writers[@]}"
  else
    "${compose[@]}" up "${wait_args[@]}" "${writers[@]}"
  fi
}
storage_format() {
  if [[ -z $(setting services app environment MP_CRM_S3_BUCKET) ]]; then
    printf 1
  else
    [[ -n $storage_hook ]] || fail 'Provide --storage-hook for a coordinated S3 snapshot (see OPERATIONS.md)'
    printf 2
  fi
}
image_id() { docker image inspect --format '{{.Id}}' -- "$1"; }
db_tool() { "${compose[@]}" run --rm --no-deps -T db-tools "$@"; }
archive() {
  local container=$1 image=$2 directory=$3
  docker run --rm --pull never --network none --volumes-from "$container:ro" --entrypoint tar "$image" -czf - -C "/data/$directory" .
}
extract() {
  "${compose[@]}" run --rm --no-deps -T --entrypoint python app -c '
import sys
import tarfile
from pathlib import Path

root = Path(sys.argv[1])
if any(root.iterdir()):
    raise SystemExit("Restore requires empty file and configuration volumes")
with tarfile.open(fileobj=sys.stdin.buffer, mode="r|gz") as archive:
    for member in archive:
        if not (member.isfile() or member.isdir()):
            raise SystemExit("The archive contains an unsupported file type")
        archive.extract(member, root, filter="data")
' "/data/$1"
}
retain_development_image() {
  local container image reference existing
  container=$("${compose[@]}" ps -a -q app)
  [[ $container =~ ^[0-9a-f]{12,64}$ ]] || fail 'Expected exactly one installed app container'
  image=$(docker inspect --format '{{.Image}}' "$container")
  [[ $image =~ ^sha256:[0-9a-f]{64}$ ]] || fail 'Cannot identify the running application image'
  reference="$project-development:backup-${image#sha256:}"

  if existing=$(image_id "$reference" 2>/dev/null); then
    [[ $existing == "$image" ]] || fail 'Backup image tag references another image'
  else
    [[ $(image_id "$image") == "$image" ]] || fail 'Original application image is unavailable'
    docker image tag "$image" "$reference" >&2
  fi

  [[ $(image_id "$reference") == "$image" ]] || fail 'Cannot retain the original application image'
  backup_image_ref=$reference
}

backup_image_ref=
backup() {
  local app_container image source_container backup_destination format archive_image
  local files=(settings.env snapshot.meta database.dump configuration.tar.gz files.tar.gz)
  format=$(storage_format)
  app_container=$("${compose[@]}" ps -a -q app)
  [[ $app_container =~ ^[0-9a-f]{12,64}$ ]] || fail 'Expected exactly one installed app container'
  image=$(docker inspect --format '{{.Image}}' "$app_container")
  [[ $image =~ ^sha256:[0-9a-f]{64}$ ]] || fail 'Cannot identify the running application image'
  archive_image=${backup_image_ref:-$image}
  [[ $(image_id "$archive_image") == "$image" ]] || fail 'Original backup image is unavailable'
  # Reject a different database or storage target before stopping anything.
  source_container=$(docker inspect --type container --format '{{json .}}' "$app_container")
  # A release update also checks the candidate's endpoint and mounts before downtime.
  printf '%s\n%s\n' "$source_container" "${1:-$configuration}" | python3 -c '
import json
import os
import sys

container = json.loads(sys.stdin.readline())
configuration = json.load(sys.stdin)
app = configuration["services"]["app"]
actual = dict(entry.split("=", 1) for entry in container["Config"]["Env"])
proposed = app["environment"]
keys = ("MP_CRM_DATABASE_HOST", "MP_CRM_DATABASE_PORT", "MP_CRM_DATABASE_NAME", "MP_CRM_DATABASE_USER", "MP_CRM_S3_BUCKET", "MP_CRM_S3_ENDPOINT", "MP_CRM_S3_REGION")
if any(actual.get(key, "") != proposed.get(key, "") for key in keys):
    raise SystemExit("Backup requires the settings of the running database and storage")

for variable, path in {"MP_CRM_CONFIGURATION_SOURCE_ROOT": "/data/configuration", "MP_CRM_FILE_STORAGE_ROOT": "/data/files"}.items():
    if actual.get(variable) != path or proposed.get(variable) != path:
        raise SystemExit("Backup requires the standard configuration and file paths")

actual_mounts = {mount["Destination"]: mount for mount in container["Mounts"]}
proposed_mounts = {mount["target"]: mount for mount in app.get("volumes", [])}
for destination in ("/data/configuration", "/data/files"):
    original = actual_mounts.get(destination, {})
    candidate = proposed_mounts.get(destination, {})
    kind = candidate.get("type")
    if kind == "volume" and original.get("Type") == "volume":
        volume = configuration["volumes"].get(candidate.get("source"), {})
        name = volume.get("name")
        if name and name == original.get("Name"):
            continue
    if kind == "bind" and original.get("Type") == "bind":
        if os.path.realpath(candidate["source"]) == os.path.realpath(original["Source"]):
            continue
    raise SystemExit(f"Keep the running storage mount for {destination} when backing up")
'
  backup_destination=$(realpath -m -- "$backup_path")
  [[ $backup_destination != "$root" && $backup_destination != "$root/"* ]] || fail 'Keep backups outside the checkout'
  mkdir -m 0700 -- "$backup_path"
  cp -- "$env_file" "$backup_path/settings.env"
  chmod 0600 "$backup_path/settings.env"
  printf 'format=%s\nproject=%s\nimage=%s\ndatabase_host=%s\nexternal_postgres=%s\n' \
    "$format" "$project" "$image" "$database_host" "$external_postgres" > "$backup_path/snapshot.meta"
  if $managed; then
    python3 -c 'import json,sys; m=json.load(open(sys.argv[1])); print("release="+m["version"]); print("image_ref="+m["image"])' \
      "$root/deploy/release.json" >> "$backup_path/snapshot.meta"
  fi
  "${compose[@]}" stop "${writers[@]}"
  if [[ $format == 2 ]]; then
    python3 "$root/deploy/storage_snapshot.py" backup "$storage_hook" "$backup_path/storage.json" <<< "$configuration"
    files+=(storage.json)
  fi
  db_tool pg_dump --format=custom > "$backup_path/database.dump"
  # Archive only the existing container's storage, using the image that wrote it.
  archive "$app_container" "$archive_image" configuration > "$backup_path/configuration.tar.gz"
  archive "$app_container" "$archive_image" files > "$backup_path/files.tar.gz"
  (cd -- "$backup_path" && sha256sum "${files[@]}" > SHA256SUMS)
  verify_snapshot "$backup_path"
  printf 'Backup complete at %s. Writers are stopped.\n' "$backup_path"
}
restore() {
  local format
  format=$(storage_format)
  verify_snapshot "$backup_path"
  [[ $format == "$(sed -n 's/^format=//p' "$backup_path/snapshot.meta")" ]] || fail 'Restore requires the original attachment storage mode'
  local source_image source_project source_host source_external target_image tables
  source_image=$(sed -n 's/^image=//p' "$backup_path/snapshot.meta")
  source_project=$(sed -n 's/^project=//p' "$backup_path/snapshot.meta")
  source_host=$(sed -n 's/^database_host=//p' "$backup_path/snapshot.meta")
  source_external=$(sed -n 's/^external_postgres=//p' "$backup_path/snapshot.meta")
  [[ $source_image =~ ^sha256:[0-9a-f]{64}$ ]] || fail 'Invalid source image identity'
  [[ $project != "$source_project" ]] || fail 'Choose a new Compose project for recovery'
  if $external_postgres && [[ $source_external == true && $source_host == "$database_host" ]]; then
    fail 'Recover an external backup into a separate PostgreSQL cluster'
  fi
  target_image=$(setting services app image)
  [[ $(image_id "$target_image") == "$source_image" ]] || fail 'Recover with the exact source image before updating'
  [[ -z $("${compose[@]}" ps -a -q) ]] || fail 'Recovery target already has containers'
  [[ -z $(docker volume ls -q --filter "label=com.docker.compose.project=$project") ]] || fail 'Recovery target already has volumes'
  start_dependencies
  tables=$(db_tool psql -X -qAt -v ON_ERROR_STOP=1 -c \
    "SELECT count(*) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'p', 'f') AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%';")
  [[ $tables == 0 ]] || fail 'Recovery requires an empty PostgreSQL database'
  if [[ $format == 2 ]]; then
    python3 "$root/deploy/storage_snapshot.py" restore "$storage_hook" "$backup_path/storage.json" <<< "$configuration"
  fi
  "${compose[@]}" run --rm --no-deps -T install mp-crm-database-roles --prepare
  db_tool pg_restore --single-transaction --exit-on-error --dbname="$(setting services app environment MP_CRM_DATABASE_NAME)" < "$backup_path/database.dump"
  extract configuration < "$backup_path/configuration.tar.gz"
  extract files < "$backup_path/files.tar.gz"
  start_application
  printf 'Recovery complete in project %s. Verify application data before cutover.\n' "$project"
}
initialize() {
  local email=$1 username=${2:-} display_name=${3:-} password install_args=() fingerprint marker empty lock_result db_input db_output db_pid
  local install_status=0 release_status=0
  local pg_options=(-X -qAt -v ON_ERROR_STOP=1)
  IFS= read -r password || fail 'Expected a password line on stdin'
  [[ -n $password ]] || fail 'Empty administrator password'
  if $development; then
    docker build -f "$root/Dockerfile" --target development -t "$MP_CRM_IMAGE" "$root" </dev/null
  fi
  start_dependencies
  if $external_postgres; then
    # Hold a database-scoped lock through bootstrap. Different projects (even
    # on different Docker hosts) must not both claim the same empty database.
    coproc EXTERNAL_CLAIM { db_tool psql "${pg_options[@]}"; }
    db_pid=$EXTERNAL_CLAIM_PID
    db_input=${EXTERNAL_CLAIM[1]}
    db_output=${EXTERNAL_CLAIM[0]}
    printf '%s\n' "SELECT pg_try_advisory_lock(hashtextextended('mp-crm/first-install', 0));" >&"$db_input"
    IFS= read -r -t 45 lock_result <&"$db_output" || fail 'Cannot claim the external database for installation'
    [[ $lock_result == t ]] || fail 'Another installer is already initializing this database'
    # Bind recovery after interruption to this exact resolved database and its roles.
    marker="$root/.runtime/initialize-$project"
    fingerprint=$(python3 -c 'import hashlib,json,sys
env=json.load(sys.stdin)["services"]["install"]["environment"]
binding={k:v for k,v in env.items() if k.startswith(("MP_CRM_DATABASE_", "MP_CRM_RUNTIME_DATABASE_", "MP_CRM_PUBLISHER_DATABASE_", "PGSSL"))}
print(hashlib.sha256(json.dumps(binding, sort_keys=True).encode()).hexdigest())' <<< "$configuration")
    if [[ ! -f $marker || $(<"$marker") != "$fingerprint" ]]; then
      empty=$(db_tool psql "${pg_options[@]}" \
        -v runtime="$(setting services install environment MP_CRM_RUNTIME_DATABASE_USER)" \
        -v publisher="$(setting services install environment MP_CRM_PUBLISHER_DATABASE_USER)" <<'SQL'
SELECT NOT EXISTS (
  SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
) AND NOT EXISTS (
  -- Role provisioning transactionally checks the derived restore role's
  -- membership before committing. A new publisher cannot have any members.
  SELECT FROM pg_roles WHERE rolname IN (:'runtime', :'publisher')
);
SQL
)
      [[ $empty == t ]] || fail 'First installation requires an empty external database and unused role names'
      printf '%s\n' "$fingerprint" > "$marker"
    fi
  fi
  # Reuse the effective install command, including the development migration flags.
  mapfile -t install_args < <(python3 -c 'import json,sys; print(*json.load(sys.stdin)["services"]["install"]["command"], sep="\n")' <<< "$configuration")
  (( ${#install_args[@]} )) || fail 'Missing installation command'
  printf '%s\n' "$password" | "${compose[@]}" run --rm --no-deps -T --entrypoint sh install -ec '
    IFS= read -r BOOTSTRAP_ADMIN_PASSWORD
    BOOTSTRAP_ADMIN_EMAIL=$1
    export BOOTSTRAP_ADMIN_EMAIL BOOTSTRAP_ADMIN_PASSWORD
    if [ -n "$2" ]; then export BOOTSTRAP_ADMIN_USERNAME="$2"; fi
    if [ -n "$3" ]; then export BOOTSTRAP_ADMIN_DISPLAY_NAME="$3"; fi
    shift 3
    exec "$@"
  ' sh "$email" "$username" "$display_name" "${install_args[@]}" || install_status=$?
  unset password
  if $external_postgres; then
    # Finish releasing the claim before a wizard can retry a rejected email.
    printf '\\q\n' >&"$db_input" || release_status=$?
    wait "$db_pid" || release_status=$?
    (( release_status == 0 )) || fail 'Cannot release the external database installation lock'
  fi
  (( install_status == 0 )) || return "$install_status"
  start_application
}
upgrade_release() (
  local stage image relative index target_configuration
  local candidate_compose=("${compose[@]}")
  stage=$(mktemp -d "$root/.runtime/releases/candidate.XXXXXXXX")
  # Before activation this private staging directory contains only downloaded files.
  trap 'rm -rf -- "$stage"' EXIT
  if [[ -n $release_assets ]]; then
    image=$(python3 "$root/deploy/release.py" unpack "$release_version" "$release_assets" "$stage")
  else
    image=$(python3 "$root/deploy/release.py" fetch "$release_version" "$stage")
  fi
  [[ $image == "$(pinned_image "$stage")" ]] || fail 'Staged image differs from the release manifest'
  if ! $local_image; then docker pull "$image"; fi
  image_id "$image" >/dev/null
  for index in "${!candidate_compose[@]}"; do
    case ${candidate_compose[index]} in
      "$root/compose.yaml"|"$root/compose.https.yaml"|"$root/compose.external-postgres.yaml"|"$root/compose.external-proxy.yaml"|"$root/compose.external-data.yaml")
        candidate_compose[index]="$stage/${candidate_compose[index]##*/}" ;;
    esac
  done
  target_configuration=$(MP_CRM_IMAGE="$image" "${candidate_compose[@]}" --profile tools config --format json)
  check_database_configuration "$target_configuration"
  check_image_pin "$image" "$target_configuration"
  backup "$target_configuration"
  relative="releases/$(basename "$stage")"
  ln -s -- "$relative" "$stage/activate"
  # Keep the stage on interruption once activation can become visible.
  trap - EXIT
  mv -Tf -- "$stage/activate" "$root/.runtime/current-release"
  # The updated launcher owns the new version's migration and start procedures.
  # Release the old process lock when replacing the process.
  if $https; then explicit_options+=(--https); fi
  if $external_proxy_network; then explicit_options+=(--external-proxy-network); fi
  if $external_data_network; then explicit_options+=(--external-data-network); fi
  if $external_postgres; then explicit_options+=(--external-postgres); fi
  if $local_cache; then explicit_options+=(--cache); fi
  flock -u 9
  exec bash "$root/deploy/crm.sh" --env-file "$env_file" --project-name "$project" "${explicit_options[@]}" start 9>&-
)
case $command in
  initialize) shift; initialize "$@" ;;
  start)
    if $development; then docker build -f "$root/Dockerfile" --target development -t "$MP_CRM_IMAGE" "$root"; fi
    start_application
    ;;
  stop) "${compose[@]}" stop ;;
  backup) backup ;;
  reload)
    $development || fail 'Reload applies to a development checkout'
    retain_development_image
    docker build -f "$root/Dockerfile" --target development -t "$MP_CRM_IMAGE" "$root"
    backup
    start_application
    ;;
  update)
    if [[ -n $release_version ]]; then upgrade_release; exit; fi
    ! $development || fail 'Use reload to rebuild a development checkout'
    if ! $local_image; then "${compose[@]}" pull app; fi
    image_id "$(setting services app image)" >/dev/null
    backup
    start_application
    ;;
  restore) restore ;;
esac
