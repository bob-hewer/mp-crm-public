#!/usr/bin/env bash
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
  --local-image          Use an already loaded image for update
Commands: start, stop, status, reload, update, backup, verify, restore
  reload and update require a backup directory; reload builds the checkout.
  backup stops the application and leaves it stopped.
  restore requires a fresh project and the original application image.
HELP
}

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
env_file="$root/.env"
development=false
external_postgres=false
local_cache=false
publish_postgres=false
local_image=false
overrides=()
project_override=
while [[ ${1:-} == --* ]]; do
  case $1 in
    --env-file) env_file=${2:?Missing env file}; shift ;;
    --project-name) project_override=${2:?Missing project name}; shift ;;
    --development) development=true ;;
    --external-postgres) external_postgres=true ;;
    --cache) local_cache=true ;;
    --publish-postgres) publish_postgres=true ;;
    --local-image) local_image=true ;;
    --override) overrides+=(-f "$(realpath -e -- "${2:?Missing overlay file}")"); shift ;;
    --help) usage; exit 0 ;;
    *) fail "Unknown option: $1" ;;
  esac
  shift
done
command=${1:-}
backup_path=${2:-}
case $command in
  start|stop|status) (( $# == 1 )) || fail 'Unexpected arguments' ;;
  reload|update|backup|verify|restore) (( $# == 2 )) || fail 'A backup directory is required' ;;
  *) usage >&2; exit 2 ;;
esac
if $local_image && [[ $command != update ]]; then fail '--local-image is an update option'; fi

verify_snapshot() (
  cd -- "$1"
  for file in settings.env snapshot.meta database.dump configuration.tar.gz files.tar.gz SHA256SUMS; do
    [[ -f $file && ! -L $file ]] || fail "Missing regular backup file: $file"
  done
  [[ $(sed -n 's/^format=//p' snapshot.meta) == 1 ]] || fail 'Unsupported backup format'
  # The manifest may only address the expected files within this directory.
  local expected actual
  expected=$(printf '%s\n' configuration.tar.gz database.dump files.tar.gz settings.env snapshot.meta)
  actual=$(sed -n 's/^[0-9a-f]\{64\}  //p' SHA256SUMS | LC_ALL=C sort)
  [[ $actual == "$expected" && $(wc -l < SHA256SUMS) == 5 ]] || fail 'Unexpected checksum inventory'
  sha256sum --check --strict --status SHA256SUMS || fail 'Backup checksum mismatch'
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
configuration=$("${compose[@]}" --profile tools config --format json)
project=$(setting name)
[[ $project =~ ^[a-z0-9][a-z0-9_-]*$ ]] || fail 'Invalid Compose project name'
database_host=$(setting services app environment MP_CRM_DATABASE_HOST)
if $external_postgres; then
  [[ -n $database_host && $database_host != db ]] || fail 'Set MP_CRM_DATABASE_HOST to the external PostgreSQL host'
else
  [[ $database_host == db && $(setting services app environment MP_CRM_DATABASE_PORT) == 5432 ]] || fail 'Select --external-postgres for a custom PostgreSQL endpoint'
fi
case $command in
  backup|reload|update|restore)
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
' <<< "$configuration"
    ;;
esac
cache_url=$(setting services app environment MP_CRM_CACHE_REDIS_URL)
if $local_cache; then
  [[ -z $cache_url || $cache_url == redis://redis:6379/0 ]] || fail 'Choose either the bundled cache or an external Redis URL'
  export MP_CRM_CACHE_REDIS_URL=redis://redis:6379/0
  compose+=(--profile cache)
elif [[ $cache_url == redis://redis:* ]]; then
  fail 'Select --cache to start the bundled Redis service'
fi
if $development && [[ $command == start || $command == reload ]]; then
  # Separate per-project tags protect parallel checkouts. Build before stopping writers.
  export MP_CRM_IMAGE="$project-development:local"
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
  "${compose[@]}" up "${wait_args[@]}" "${writers[@]}"
}
require_disk_storage() {
  [[ -z $(setting services app environment MP_CRM_S3_BUCKET) ]] || fail 'Coordinate database and object-store backups using the external-storage procedure in OPERATIONS.md'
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
backup() {
  require_disk_storage
  local app_container image source_container backup_destination
  app_container=$("${compose[@]}" ps -a -q app)
  [[ $app_container =~ ^[0-9a-f]{12,64}$ ]] || fail 'Expected exactly one installed app container'
  image=$(docker inspect --format '{{.Image}}' "$app_container")
  [[ $image =~ ^sha256:[0-9a-f]{64}$ ]] || fail 'Cannot identify the running application image'
  # Reject a different database or storage target before stopping anything.
  source_container=$(docker inspect --type container --format '{{json .}}' "$app_container")
  printf '%s\n%s\n' "$source_container" "$configuration" | python3 -c '
import json
import os
import sys

container = json.loads(sys.stdin.readline())
configuration = json.load(sys.stdin)
app = configuration["services"]["app"]
actual = dict(entry.split("=", 1) for entry in container["Config"]["Env"])
proposed = app["environment"]
keys = ("MP_CRM_DATABASE_HOST", "MP_CRM_DATABASE_PORT", "MP_CRM_DATABASE_NAME", "MP_CRM_DATABASE_USER", "MP_CRM_S3_BUCKET")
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
  printf 'format=1\nproject=%s\nimage=%s\ndatabase_host=%s\nexternal_postgres=%s\n' \
    "$project" "$image" "$database_host" "$external_postgres" > "$backup_path/snapshot.meta"
  "${compose[@]}" stop "${writers[@]}"
  db_tool pg_dump --format=custom > "$backup_path/database.dump"
  # Archive only the existing container's storage, using the image that wrote it.
  archive "$app_container" "$image" configuration > "$backup_path/configuration.tar.gz"
  archive "$app_container" "$image" files > "$backup_path/files.tar.gz"
  (cd -- "$backup_path" && sha256sum settings.env snapshot.meta database.dump configuration.tar.gz files.tar.gz > SHA256SUMS)
  verify_snapshot "$backup_path"
  printf 'Backup complete at %s. Writers are stopped.\n' "$backup_path"
}
restore() {
  require_disk_storage
  verify_snapshot "$backup_path"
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
  "${compose[@]}" run --rm --no-deps -T install mp-crm-database-roles --prepare
  db_tool pg_restore --single-transaction --exit-on-error --dbname="$(setting services app environment MP_CRM_DATABASE_NAME)" < "$backup_path/database.dump"
  extract configuration < "$backup_path/configuration.tar.gz"
  extract files < "$backup_path/files.tar.gz"
  start_application
  printf 'Recovery complete in project %s. Verify application data before cutover.\n' "$project"
}
case $command in
  start)
    if $development; then docker build -f "$root/Dockerfile" --target development -t "$MP_CRM_IMAGE" "$root"; fi
    start_application
    ;;
  stop) "${compose[@]}" stop ;;
  backup) backup ;;
  reload)
    $development || fail 'Reload applies to a development checkout'
    docker build -f "$root/Dockerfile" --target development -t "$MP_CRM_IMAGE" "$root"
    backup
    start_application
    ;;
  update)
    ! $development || fail 'Use reload to rebuild a development checkout'
    if ! $local_image; then "${compose[@]}" pull app; fi
    image_id "$(setting services app image)" >/dev/null
    backup
    start_application
    ;;
  restore) restore ;;
esac
