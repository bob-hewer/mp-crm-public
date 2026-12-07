#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
temporary=$(mktemp -d)
trap 'rm -rf -- "$temporary"' EXIT
cp "$root/.env.example" "$temporary/.env"
cat >> "$temporary/.env" <<'ENV'
POSTGRES_PASSWORD=test-owner-only
MP_CRM_RUNTIME_DATABASE_PASSWORD=test-runtime-only
MP_CRM_PUBLISHER_DATABASE_PASSWORD=test-publisher-only
ENV

# Resolve each launcher's exact Compose configuration with the real CLI and
# intercept only daemon operations so this check needs no running services.
export CRM_TEST_DOCKER=$(command -v docker)
cat > "$temporary/docker" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
if [[ $1 == build ]]; then exit 0; fi
args=("$@")
for index in "${!args[@]}"; do
  if [[ ${args[index]} == run && -n ${CRM_TEST_INSTALL_STATUS:-} ]]; then
    IFS= read -r input
    if [[ " ${args[*]:index+1} " == *' db-tools psql '* ]]; then
      printf 't\n'
      if [[ $input == *pg_try_advisory_lock* ]]; then
        IFS= read -r release
        [[ $release == '\q' ]]
        printf 'released\n' > "$CRM_TEST_CLAIM"
        exit "${CRM_TEST_CLAIM_STATUS:-0}"
      fi
      exit
    fi
    exit "$CRM_TEST_INSTALL_STATUS"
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
done
exec "${CRM_TEST_DOCKER:?}" "$@"
SH
chmod +x "$temporary/docker"
export PATH="$temporary:$PATH"

project="launcher-contract-${temporary##*.}"
project=${project,,}
trap 'rm -f -- "$root/.runtime/compose-$project.lock" "$root/.runtime/initialize-$project"; rm -rf -- "$temporary"' EXIT
launcher=(bash "$root/deploy/crm.sh" --env-file "$temporary/.env" --project-name "$project" --development)
standard=$("${launcher[@]}" start)
[[ $standard == *'api-private'* && $standard != *'api-published'* ]]
[[ " $standard " == *' vite '* ]]
[[ " $standard " == *' --force-recreate web worker app publisher restore install vite '* ]]

if grep -Eq '^start .*--force-recreate (db|redis)$' <<< "$standard"; then
  echo 'Development startup forced recreation of a database service' >&2
  exit 1
fi

diagnostic=$("${launcher[@]}" --override "$root/compose.local.yaml" start)
[[ $diagnostic == *'api-published'* && $diagnostic != *'api-private'* ]]

# The next attempt must see a released external claim. Launcher failures must
# stay distinguishable from the installer status reserved for a rejected email.
for install_status in 65 1 0; do
  rm -f -- "$temporary/claim"
  status=0
  result=$(CRM_TEST_INSTALL_STATUS="$install_status" CRM_TEST_CLAIM="$temporary/claim" \
    MP_CRM_DATABASE_HOST=external-pg.example.org "${launcher[@]}" --external-postgres \
    initialize admin@example.org <<< disposable-only) || status=$?
  [[ $status == "$install_status" && -f $temporary/claim ]]
  if (( install_status == 0 )); then [[ $result == *'start '* ]]; else [[ -z $result ]]; fi
done
status=0
CRM_TEST_INSTALL_STATUS=65 CRM_TEST_CLAIM="$temporary/claim" CRM_TEST_CLAIM_STATUS=65 \
  MP_CRM_DATABASE_HOST=external-pg.example.org "${launcher[@]}" --external-postgres \
  initialize admin@example.org <<< disposable-only 2>"$temporary/claim-error" || status=$?
[[ $status == 2 && $(<"$temporary/claim-error") == *'Cannot release the external database installation lock'* ]]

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
MP_CRM_IMAGE=other:local bash "$instance/deploy/crm.sh" compose config --format json |
  python3 -c 'import json,sys; s=json.load(sys.stdin)["services"]; assert s["app"]["image"]==sys.argv[1] and "redis" in s' "$pinned"
printf '%s\n' '--cache; echo invalid' > "$instance/.crm-options"
if bash "$instance/deploy/crm.sh" compose config --quiet >/dev/null 2>&1; then
  echo 'Launcher accepted an unknown persistent option' >&2
  exit 1
fi
# A command that opened the previous launcher before an update must run the
# next version's code once its lock becomes available.
: > "$instance/.crm-options"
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
