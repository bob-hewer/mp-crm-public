#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
compose=(docker compose --env-file "$root/.env.example" -f "$root/compose.yaml")
grep -Eq '^          create_host_path: true$' "$root/compose.yaml"
temporary=$(mktemp -d)
trap 'rm -rf -- "$temporary"' EXIT
cp "$root/compose.yaml" "$temporary/"

for missing in DB_HOST DB_PORT DB_NAME DB_USER DB_PASSWORD; do
  if env MP_CRM_IMAGE=registry.example.test/crm MP_CRM_IMAGE_TAG=0.1.0-alpha.3 \
     MP_CRM_URL=https://crm.example.test DB_HOST=db DB_PORT=5432 \
     DB_NAME=crm_records DB_USER=crm_owner DB_PASSWORD=test-password "$missing=" \
     "${compose[@]}" config --quiet > "$temporary/error" 2>&1; then
    printf 'Compose accepted an empty %s.\n' "$missing" >&2
    exit 1
  fi
  grep -Fq "Set $missing" "$temporary/error"
done

MP_CRM_IMAGE=registry.example.test/crm MP_CRM_IMAGE_TAG=0.1.0-alpha.3 \
  MP_CRM_URL=https://crm.example.test DB_HOST=db DB_PORT=5432 \
  DB_NAME=crm_records DB_USER=crm_owner DB_PASSWORD=test-password \
  "${compose[@]}" --profile tools config --format json |
  python3 -c '
import json, sys

config = json.load(sys.stdin)
services = config["services"]
assert set(services) == {"db", "db-tools", "install", "app", "worker", "web"}
assert all(services[name]["image"] == "registry.example.test/crm:0.1.0-alpha.3" for name in ("app", "install", "worker", "web"))
for name in ("app", "install", "worker"):
    settings = services[name]["environment"]
    assert settings["MP_CRM_DATABASE_USER"] == "crm_owner", name
    assert settings["MP_CRM_DATABASE_PASSWORD"] == "test-password", name
    assert settings["MP_CRM_DATABASE_NAME"] == "crm_records", name
    assert settings["MP_CRM_AUTH_WEB_ORIGIN"] == "https://crm.example.test", name
    assert not any(key.startswith("BOOTSTRAP_ADMIN_") for key in settings), name
assert services["db-tools"]["environment"]["PGUSER"] == "crm_owner"
assert services["db"]["environment"]["POSTGRES_DB"] == "crm_records"
assert services["db"]["environment"].get("POSTGRES_USER") != "crm_owner"
assert services["db"]["configs"]
assert services["install"]["command"] == ["mp-crm-install", "--transition"]
assert services["app"]["depends_on"]["install"]["condition"] == "service_completed_successfully"
assert "deploy" not in config["volumes"]
assert all(mount["target"] != "/data/deploy" for name, service in services.items()
           if name != "install" for mount in service.get("volumes", ()))
mount, = [mount for mount in services["install"]["volumes"] if mount["target"] == "/data/deploy"]
assert mount["type"] == "bind" and mount["source"].endswith("/deploy")
assert not mount.get("read_only") and mount["bind"].get("create_host_path", True)
assert services["install"]["user"] == "0:0"
'

cat > "$temporary/.env" <<'ENV'
MP_CRM_IMAGE=registry.example.test/crm
MP_CRM_IMAGE_TAG=0.1.0-alpha.3
MP_CRM_URL=https://crm.example.test
DB_HOST=db
DB_PORT=5432
DB_NAME=crm_records
DB_USER=crm_owner
DB_PASSWORD=test-password
ENV
docker compose --project-directory "$temporary" config --format json | python3 -c '
import json, sys

mount, = [mount for mount in json.load(sys.stdin)["services"]["install"]["volumes"]
          if mount["target"] == "/data/deploy"]
assert mount["source"] == sys.argv[1] + "/deploy" and mount["bind"].get("create_host_path", True)
' "$temporary"

MP_CRM_IMAGE_REF=local-development:local MP_CRM_URL=http://localhost:3200 \
  DB_HOST=db DB_PORT=5432 DB_NAME=dev_crm DB_USER=dev_crm DB_PASSWORD=test-password \
  "${compose[@]}" -f "$root/compose.development.yaml" config --format json |
  python3 -c '
import json, sys

services = json.load(sys.stdin)["services"]
assert services["app"]["image"] == services["vite"]["image"] == "local-development:local"
assert services["app"]["environment"]["MP_CRM_ENV"] == "development"
assert services["install"]["command"] == ["mp-crm-install", "--transition", "--refresh-local-factory"]
'

printf '%s\n' 'Single-owner Compose configuration passed.'
