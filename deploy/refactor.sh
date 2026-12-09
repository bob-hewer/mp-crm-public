#!/usr/bin/env bash
set -euo pipefail

if [[ $# == 1 && $1 == up ]]; then
  action=(up -d --wait)
elif [[ $# == 1 && $1 == down ]]; then
  action=(stop)
else
  printf 'Usage: %s up|down\n' "$0" >&2
  exit 2
fi

deploy_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
root=$(dirname -- "$deploy_dir")

exec bash "$deploy_dir/crm.sh" --env-file "$root/.env.data" \
  --development --publish-postgres --cache --override "$root/compose.redis-port.yaml" \
  compose "${action[@]}" db redis
