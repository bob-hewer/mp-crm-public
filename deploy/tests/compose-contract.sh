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
compose=(docker compose --env-file "$temporary/.env" -f "$root/compose.yaml")
"${compose[@]}" config --format json > "$temporary/default.json"
MP_CRM_DATABASE_HOST=postgres.example.test MP_CRM_CACHE_REDIS_URL=rediss://redis.example.test:6379/0 \
  MP_CRM_DATABASE_SSLMODE=verify-full MP_CRM_DATABASE_SSLROOTCERT=system \
  "${compose[@]}" -f "$root/compose.external-postgres.yaml" config --format json > "$temporary/external.json"
"${compose[@]}" --profile cache -f "$root/compose.development.yaml" \
  config --format json > "$temporary/development.json"
MP_CRM_DATABASE_PORT=15441 MP_CRM_REDIS_PORT=16381 bash "$root/deploy/crm.sh" \
  --env-file "$temporary/.env" --development --publish-postgres --cache \
  --override "$root/compose.local.yaml" compose config --format json > "$temporary/development-ports.json"
MP_CRM_WEB_ADDRESS=crm.example.test WEB_HOST=0.0.0.0 WEB_PORT=443 \
  "${compose[@]}" -f "$root/compose.https.yaml" config --format json > "$temporary/https.json"
MP_CRM_ENV=production \
MP_CRM_AUTH_WEB_ORIGIN=https://crm.example.test \
MP_CRM_DATABASE_HOST=postgres.example.test \
MP_CRM_DATABASE_SSLMODE=disable \
MP_CRM_CACHE_REDIS_URL=redis://cache.example.test:6379/0 \
MP_CRM_PROXY_NETWORK=test-shared-web \
MP_CRM_DATA_NETWORK=test-shared-data \
MP_CRM_WEB_PROXY_ALIAS=crm-test-web \
  bash "$root/deploy/crm.sh" --env-file "$temporary/.env" \
  --external-postgres --external-data-network --external-proxy-network \
  compose --profile tools config --format json > "$temporary/external-networks.json"
uv run --no-project --python "$(cat "$root/app/server/.python-version")" python - "$temporary" "$root" <<'PY'
import ast
import json
from pathlib import Path
import re
import sys

path = Path(sys.argv[1])
root = Path(sys.argv[2])
template = (root / ".env.example").read_text()
documented = set(re.findall(r"^(?:# )?([A-Z][A-Z_0-9]*)=", template, re.M))
for compose in (
    "compose.yaml",
    "compose.local.yaml",
    "compose.development.yaml",
    "compose.https.yaml",
    "compose.external-postgres.yaml",
    "compose.database-port.yaml",
    "compose.external-proxy.yaml",
    "compose.external-data.yaml",
):
    keys = set(re.findall(r"(?<!\$)\$\{([A-Z][A-Z_0-9]*)", (root / compose).read_text()))
    assert keys <= documented, (compose, sorted(keys - documented))

source = root / "app/server/src/mp_crm"
for file, classname, prefix in (
    ("core/config/settings.py", "Settings", "MP_CRM_"),
    ("bootstrap/install_cli.py", "AdministratorSettings", "BOOTSTRAP_ADMIN_"),
    ("bootstrap/database_roles_cli.py", "RoleSettings", "MP_CRM_"),
):
    tree = ast.parse((source / file).read_text())
    model = next(
        node for node in tree.body
        if isinstance(node, ast.ClassDef) and node.name == classname
    )
    keys = {
        prefix + field.target.id.upper()
        for field in model.body
        if isinstance(field, ast.AnnAssign) and isinstance(field.target, ast.Name)
    }
    assert keys <= documented, (classname, sorted(keys - documented))

process_env = re.compile(r"process\.env(?:\.([A-Z][A-Z_0-9]*)|\['([A-Z][A-Z_0-9]*)'\])")
client = root / "app/client"
for file in (
    client / "vite.config.ts",
    *client.glob("*.playwright.config.ts"),
    *(client / "tests/e2e").glob("*.spec.ts"),
):
    keys = {dotted or bracketed for dotted, bracketed in process_env.findall(file.read_text())}
    assert keys <= documented, (file, sorted(keys - documented))

load = lambda mode: json.loads((path / f"{mode}.json").read_text())["services"]
default = load("default")
assert set(default) == {"db", "install", "app", "worker", "publisher", "restore", "web"}
assert default["install"]["depends_on"]["db"]["condition"] == "service_healthy"
assert default["app"]["environment"]["MP_CRM_DATABASE_USER"] == "mp_crm_runtime"
assert default["publisher"]["environment"]["MP_CRM_DATABASE_USER"] == "mp_crm_publisher"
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
assert not external["install"].get("depends_on")
for name in ("app", "install", "publisher", "restore", "worker"):
    assert external[name]["environment"]["MP_CRM_DATABASE_HOST"] == "postgres.example.test"
    assert external[name]["environment"]["PGSSLMODE"] == "verify-full"
    assert external[name]["environment"]["PGSSLROOTCERT"] == "system"
assert external["app"]["environment"]["MP_CRM_CACHE_REDIS_URL"] == "rediss://redis.example.test:6379/0"
shared = json.loads((path / "external-networks.json").read_text())
services = shared["services"]
assert set(services) == (set(default) - {"db"}) | {"db-tools"}
assert not services["install"].get("depends_on")
assert shared["networks"]["external-web"]["external"]
assert shared["networks"]["external-web"]["name"] == "test-shared-web"
assert shared["networks"]["external-data"]["external"]
assert shared["networks"]["external-data"]["name"] == "test-shared-data"
assert set(services["web"]["networks"]) == {"default", "external-web"}
assert "crm-test-web" in services["web"]["networks"]["external-web"]["aliases"]
assert services["web"]["environment"]["MP_CRM_WEB_ADDRESS"] == "http://:3200"
for name in ("app", "publisher", "worker", "restore", "install", "db-tools"):
    assert set(services[name]["networks"]) == {"default", "external-data"}
assert all(not service.get("ports") for service in services.values())
assert services["app"]["environment"]["PGSSLMODE"] == "disable"
assert services["db-tools"]["environment"]["PGSSLMODE"] == "disable"
assert services["db-tools"]["environment"]["PGHOST"] == "postgres.example.test"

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
assert development_ports["db"]["command"] == ["postgres", "-p", "15441"]
assert development_ports["app"]["environment"]["MP_CRM_DATABASE_PORT"] == "15441"
assert development_ports["app"]["environment"]["MP_CRM_CACHE_REDIS_URL"] == "redis://redis:16381/0"
assert development_ports["redis"]["environment"]["REDIS_PORT"] == "16381"
assert "ports" not in development_ports["redis"]
https = load("https")
assert https["web"]["environment"]["MP_CRM_WEB_ADDRESS"] == "crm.example.test"
assert {(port["published"], port["target"]) for port in https["web"]["ports"]} == {
    ("80", 3080), ("443", 3443)
}
assert all("ports" not in https[name] for name in set(https) - {"web"})
PY
if MP_CRM_DATABASE_HOST=postgres.example.test bash "$root/deploy/crm.sh" --env-file "$temporary/.env" start; then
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
bash "$root/deploy/tests/install-host.sh"
python3 "$root/deploy/tests/installer.py"
python3 "$root/deploy/tests/test-stands.py"
python3 "$root/deploy/tests/storage_snapshot.py"
bash "$root/deploy/tests/launcher-development.sh"
printf 'Compose configuration and launcher guards passed.\n'
