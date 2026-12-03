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
trap 'rm -f -- "$root/.runtime/compose-$project.lock"; rm -rf -- "$temporary"' EXIT
launcher=(bash "$root/deploy/crm.sh" --env-file "$temporary/.env" --project-name "$project" --development)
standard=$("${launcher[@]}" start)
[[ $standard == *'api-private'* && $standard != *'api-published'* ]]
[[ " $standard " == *' vite '* ]]
diagnostic=$("${launcher[@]}" --override "$root/compose.local.yaml" start)
[[ $diagnostic == *'api-published'* && $diagnostic != *'api-private'* ]]
printf 'Development launcher routing passed.\n'
