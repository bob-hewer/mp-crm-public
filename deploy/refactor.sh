#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
cd "$root"
[[ -r .env ]] || { echo 'Create a readable .env in the repository root.' >&2; exit 1; }
# Independent checkouts must never share database volumes by directory basename.
project=${COMPOSE_PROJECT_NAME:-mpcrm-go-$(printf %s "$root" | sha256sum | cut -c1-12)}
compose=(docker compose --env-file "$root/.env" -p "$project" -f "$root/docker-compose.yaml")

case ${1:-} in
    up)
        "${compose[@]}" build backend
        # Run the decision before Compose may replace a healthy backend.
        "${compose[@]}" up -d --no-deps install
        installer=$("${compose[@]}" ps -aq install)
        deadline=$((SECONDS + 150))
        while true; do
            read -r status code health < <(docker inspect --format '{{.State.Status}} {{.State.ExitCode}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$installer")
            if [[ $status == exited ]]; then
                if (( code != 0 )); then
                    "${compose[@]}" logs --no-log-prefix install
                    exit "$code"
                fi
                # A ready instance can finish before the first health poll.
                # Compose must still reconcile host port and environment changes.
                break
            fi
            [[ $status != dead ]] || exit 1
            [[ $health != healthy ]] || break
            if (( SECONDS >= deadline )); then
                echo 'Timed out waiting for install.' >&2; exit 1
            fi
            sleep 1
        done
        "${compose[@]}" up -d --no-deps --wait --wait-timeout 120 backend
        code=$(docker wait "$installer")
        "${compose[@]}" logs --no-log-prefix install
        exit "$code"
        ;;
    down) "${compose[@]}" stop ;;
    compose) shift; exec "${compose[@]}" "$@" ;;
    *) echo "Usage: $0 up|down|compose [OPTIONS]" >&2; exit 2 ;;
esac
