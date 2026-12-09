#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
temporary=$(mktemp -d)
trap 'rm -rf -- "$temporary"' EXIT
cat > "$temporary/.env" <<'ENV'
MP_CRM_IMAGE=registry.example.test/mp-crm
MP_CRM_IMAGE_TAG=alpha
MP_CRM_URL=http://localhost:3200
DB_HOST=db
DB_PORT=5432
DB_NAME=mp_crm
DB_USER=mp_crm
DB_PASSWORD=test-owner-only
ENV
compose=(docker compose --env-file "$temporary/.env" -f "$root/compose.yaml")
"${compose[@]}" config --format json > "$temporary/default.json"
DB_HOST=postgres.example.test MP_CRM_CACHE_REDIS_URL=rediss://redis.example.test:6379/0 \
  MP_CRM_DATABASE_SSLMODE=verify-full MP_CRM_DATABASE_SSLROOTCERT=system \
  "${compose[@]}" -f "$root/compose.external-postgres.yaml" config --format json > "$temporary/external.json"
DB_HOST=postgres.example.test REDIS_HOST=redis "${compose[@]}" --profile cache \
  -f "$root/compose.external-postgres.yaml" config --format json > "$temporary/external-cache.json"
"${compose[@]}" --profile cache -f "$root/compose.development.yaml" \
  config --format json > "$temporary/development.json"
DB_PORT=15441 REDIS_PORT=16381 bash "$root/deploy/crm.sh" \
  --env-file "$temporary/.env" --development --publish-postgres --cache \
  --override "$root/compose.local.yaml" compose config --format json > "$temporary/development-ports.json"
POSTGRES_PORT=5432 REDIS_PORT=16381 REDIS_PUBLISH_PORT=6379 bash "$root/deploy/crm.sh" \
  --env-file "$temporary/.env" --development --publish-postgres --cache \
  --override "$root/compose.redis-port.yaml" --project-name mp-crm-data-test \
  compose config --format json > "$temporary/development-data.json"
MP_CRM_WEB_ADDRESS=crm.example.test WEB_HOST=0.0.0.0 WEB_PORT=443 \
  "${compose[@]}" -f "$root/compose.https.yaml" config --format json > "$temporary/https.json"
MP_CRM_ENV=production \
MP_CRM_URL=https://crm.example.test \
DB_HOST=postgres.example.test \
MP_CRM_DATABASE_SSLMODE=disable \
MP_CRM_CACHE_REDIS_URL=redis://redis:6379/0 \
MP_CRM_EXTERNAL_NETWORK=test-shared-services \
MP_CRM_WEB_PROXY_ALIAS=crm-test-web \
  bash "$root/deploy/crm.sh" --env-file "$temporary/.env" \
  --external-postgres --external-data-network --external-proxy-network \
  compose --profile tools config --format json > "$temporary/external-networks.json"


uv run --no-project --python "$(cat "$root/app/server/.python-version")" python - "$temporary" "$root" <<'PY'
import json
from pathlib import Path
import sys

path = Path(sys.argv[1])

load = lambda mode: json.loads((path / f"{mode}.json").read_text())["services"]
default = load("default")
assert set(default) == {"db", "install", "app", "worker", "web"}
assert default["install"]["depends_on"]["db"]["condition"] == "service_healthy"
assert default["app"]["environment"]["MP_CRM_DATABASE_USER"] == "mp_crm"
assert all("ports" not in default[name] for name in set(default) - {"web"})
assert default["web"]["ports"][0]["host_ip"] == "127.0.0.1"
assert default["web"]["ports"][0]["target"] == 3200
assert default["web"]["command"][0] == "caddy"
assert default["web"]["environment"]["MP_CRM_WEB_ADDRESS"] == "http://:3200"
assert {mount["source"] for mount in default["web"]["volumes"]} == {"caddy-data"}
assert json.loads(default["app"]["environment"]["MP_CRM_WORKFLOW_HTTP_ORIGINS"]) == []
assert json.loads(default["app"]["environment"]["MP_CRM_WORKFLOW_HTTP_BEARER_TOKENS"]) == {}
external = load("external")
assert set(external) == set(default) - {"db"}
assert "db" not in external["install"].get("depends_on", {})
external_cache = load("external-cache")
assert set(external_cache) == set(external) | {"redis"}
assert external_cache["install"]["depends_on"] == {
    "redis": {"condition": "service_healthy", "required": False}
}
for name in ("app", "install", "worker"):
    assert external[name]["environment"]["MP_CRM_DATABASE_HOST"] == "postgres.example.test"
    assert external[name]["environment"]["PGSSLMODE"] == "verify-full"
    assert external[name]["environment"]["PGSSLROOTCERT"] == "system"
assert external["app"]["environment"]["MP_CRM_CACHE_REDIS_URL"] == "rediss://redis.example.test:6379/0"

shared = json.loads((path / "external-networks.json").read_text())
services = shared["services"]
project = shared["name"]

assert set(shared["networks"]) == {"default", "external-shared"}
assert shared["networks"]["external-shared"]["external"]
assert shared["networks"]["external-shared"]["name"] == "test-shared-services"

assert set(services) == (set(default) - {"db"}) | {"db-tools"}

for name in services:
    assert set(services[name]["networks"]) == {
        "default", "external-shared"
    }

assert "crm-test-web" in (
    services["web"]["networks"]["external-shared"]["aliases"]
)

for name in ("app",):
    assert project + "-internal-" + name in (
        services[name]["networks"]["default"]["aliases"]
    )

assert not any(service.get("ports") for service in services.values())
assert services["db-tools"]["environment"]["PGSSLMODE"] == "disable"
assert services["db-tools"]["environment"]["PGHOST"] == "postgres.example.test"
assert services["web"]["environment"]["MP_CRM_WEB_API"] == (
    project + "-internal-app:3201"
)


development = load("development")
assert development["vite"]["command"] == ["pnpm", "dev"]
assert development["web"]["command"] == default["web"]["command"]
assert development["web"]["environment"]["MP_CRM_WEB_MODE"] == "development"
assert all("ports" not in development[name] for name in set(development) - {"web"})
assert development["web"]["ports"] == default["web"]["ports"]
assert development["web"]["depends_on"]["vite"]["condition"] == "service_healthy"
assert "--refresh-local-factory" in development["install"]["command"][-1]
assert "redis" in development
development_ports = load("development-ports")
assert development_ports["app"]["ports"][0]["host_ip"] == "127.0.0.1"
assert development_ports["db"]["ports"][0]["host_ip"] == "127.0.0.1"
assert development_ports["db"]["ports"][0]["published"] == "0"
assert development_ports["db"]["ports"][0]["target"] == 15441
assert development_ports["db"]["environment"]["PGPORT"] == "15441"
assert 'postgres -p "$' in development_ports["db"]["entrypoint"][-1]
assert 'PGPORT"' in development_ports["db"]["entrypoint"][-1]
assert development_ports["app"]["environment"]["MP_CRM_DATABASE_PORT"] == "15441"
assert development_ports["app"]["environment"]["MP_CRM_CACHE_REDIS_URL"] == "redis://redis:16381/0"
assert development_ports["redis"]["environment"]["REDIS_PORT"] == "16381"
assert "ports" not in development_ports["redis"]
data_config = json.loads((path / "development-data.json").read_text())
assert data_config["name"] == "mp-crm-data-test"
assert data_config["volumes"]["postgres-data"]["name"] == "mp-crm-data-test_postgres-data"
for service, published, target in (("db", "5432", 5432), ("redis", "6379", 16381)):
    settings = data_config["services"][service]
    assert not settings.get("depends_on")
    port, = settings["ports"]
    assert (port["host_ip"], port["published"], port["target"]) == ("127.0.0.1", published, target)
https = load("https")
assert https["web"]["environment"]["MP_CRM_WEB_ADDRESS"] == "crm.example.test"
assert {(port["published"], port["target"]) for port in https["web"]["ports"]} == {
    ("80", 3080), ("443", 3443)
}
assert all("ports" not in https[name] for name in set(https) - {"web"})
PY
if DB_HOST=postgres.example.test bash "$root/deploy/crm.sh" --env-file "$temporary/.env" start; then
  echo 'Launcher accepted an external host without explicit external mode' >&2
  exit 1
fi
if bash "$root/deploy/crm.sh" --env-file "$temporary/.env" --external-postgres start; then
  echo 'Launcher accepted external mode without an external host' >&2
  exit 1
fi
cat > "$temporary/other-database.yaml" <<'OVERRIDE'
services:
  db-tools:
    environment:
      PGHOST: other-db.example.test
OVERRIDE
if bash "$root/deploy/crm.sh" --env-file "$temporary/.env" \
  --override "$temporary/other-database.yaml" backup "$temporary/snapshot" \
  > "$temporary/backup.log" 2>&1; then
  echo 'Launcher accepted a backup aimed at another PostgreSQL endpoint' >&2
  exit 1
fi
grep -Fq 'The PostgreSQL tools must use the application database endpoint' "$temporary/backup.log"
test ! -e "$temporary/snapshot"
bash "$root/deploy/tests/compose-single-owner.sh"
bash "$root/deploy/tests/install-host.sh"
python3 "$root/deploy/tests/installer.py"
python3 "$root/deploy/tests/test-stands.py"
python3 "$root/deploy/tests/storage_snapshot.py"
bash "$root/deploy/tests/launcher-development.sh"
printf 'Compose configuration and launcher guards passed.\n'
