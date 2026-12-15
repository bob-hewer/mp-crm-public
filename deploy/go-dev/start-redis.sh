#!/bin/sh
set -eu

# Delegate to the stock entrypoint as root from /data so it reconciles ownership
# on existing AOF files before dropping to the image's redis UID.
cd /data
hash=$(printf '%s' "${REDIS_PASSWORD:?Set REDIS_PASSWORD in the root .env}" | sha256sum)
hash=${hash%% *}
unset REDIS_PASSWORD
exec /usr/local/bin/docker-entrypoint.sh redis-server - \
    --bind 0.0.0.0 --port "${REDIS_PORT:-6379}" --dir /data \
    --daemonize no --appendonly yes --appendfsync everysec <<REDIS_CONFIG
user default reset on #$hash ~* &* +@all
REDIS_CONFIG
