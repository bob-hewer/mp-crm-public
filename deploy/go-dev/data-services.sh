#!/usr/bin/env bash
# Sourced by the backend supervisor. Both PIDs remain direct children of that shell.
postgres_pid=
redis_pid=

start_data_services() {
    : "${DB_NAME:?DB_NAME is required}" "${DB_USER:?DB_USER is required}" "${DB_PASSWORD:?DB_PASSWORD is required}"
    : "${REDIS_PASSWORD:?REDIS_PASSWORD is required}"
    local redis_hash bootstrap_user=mpcrm_bootstrap
    if [[ $DB_USER == "$bootstrap_user" ]]; then
        bootstrap_user=mpcrm_bootstrap_admin
    fi

    install -d -o redis -g redis -m 0700 /var/lib/redis || return 1
    redis_hash=$(printf '%s' "$REDIS_PASSWORD" | sha256sum) || return 1
    redis_hash=${redis_hash%% *}

    (
        export POSTGRES_DB="$DB_NAME" POSTGRES_USER="$bootstrap_user"
        export POSTGRES_APP_USER="$DB_USER" POSTGRES_APP_PASSWORD="$DB_PASSWORD"
        export PGPORT="${DB_PORT:-5432}"
        export POSTGRES_INITDB_ARGS='--auth-host=scram-sha-256 --auth-local=scram-sha-256'
        export POSTGRES_HOST_AUTH_METHOD=scram-sha-256
        # The bootstrap login is separate from the application's database owner.
        POSTGRES_PASSWORD=$(od -An -N32 -tx1 /dev/urandom | tr -d '[:space:]') || exit 1
        [[ ${#POSTGRES_PASSWORD} == 64 ]] || exit 1
        export POSTGRES_PASSWORD
        unset DB_PASSWORD REDIS_PASSWORD REDISCLI_AUTH PGPASSWORD
        exec /usr/local/bin/docker-entrypoint.sh postgres -p "$PGPORT" -c listen_addresses=0.0.0.0
    ) &
    postgres_pid=$!

    # stdin contains only the Redis ACL hash. Passwords never appear in argv
    # or config files, even when they contain quotes, whitespace or backslashes.
    (
        unset DB_PASSWORD REDIS_PASSWORD REDISCLI_AUTH PGPASSWORD POSTGRES_PASSWORD
        exec gosu redis env -i PATH="$PATH" HOME=/var/lib/redis redis-server - \
            --bind 0.0.0.0 --port "${REDIS_PORT:-6379}" --dir /var/lib/redis \
            --daemonize no --appendonly yes --appendfsync everysec <<REDIS_CONFIG
user default reset on #$redis_hash ~* &* +@all
REDIS_CONFIG
    ) &
    redis_pid=$!
}

# Uses TCP so a temporary socket-only PostgreSQL bootstrap server cannot pass.
# Keep diagnostics out of the result: redis-cli can print an AUTH error and then
# a PONG from an unsecured server. Only a clean authenticated PONG is accepted.
data_services_ready() {
    local host=${1:-127.0.0.1} pong
    PGPASSWORD="$DB_PASSWORD" PGCONNECT_TIMEOUT=2 timeout 3 psql \
        -X -w -q -h "$host" -p "${DB_PORT:-5432}" -U "$DB_USER" -d "$DB_NAME" \
        -v ON_ERROR_STOP=1 -c 'SELECT 1' >/dev/null 2>&1 || return 1
    pong=$(REDISCLI_AUTH="$REDIS_PASSWORD" timeout 3 redis-cli --raw \
        -h "$host" -p "${REDIS_PORT:-6379}" PING 2>&1) || return 1
    [[ $pong == PONG ]]
}

wait_data_services() {
    local deadline=$((SECONDS + 90))
    while kill -0 "$postgres_pid" 2>/dev/null && kill -0 "$redis_pid" 2>/dev/null; do
        if data_services_ready; then
            return 0
        fi
        if (( SECONDS >= deadline )); then
            printf '%s\n' 'Timed out waiting for authenticated PostgreSQL and Redis connections.' >&2
            return 1
        fi
        sleep 0.25
    done
    printf '%s\n' 'A data service exited before it became ready.' >&2
    return 1
}

stop_data_services() {
    local deadline=$((SECONDS + 20)) postgres_signalled=0 failed=0 pid process_name
    if [[ -n $redis_pid ]]; then
        kill -TERM "$redis_pid" 2>/dev/null || :
    fi
    # During initdb the PostgreSQL entrypoint is still a shell. Let it finish
    # the transactional owner hook, then fast-stop its exec'd postmaster.
    while { [[ -n $postgres_pid ]] && kill -0 "$postgres_pid" 2>/dev/null; } ||
          { [[ -n $redis_pid ]] && kill -0 "$redis_pid" 2>/dev/null; }; do
        if [[ -n $postgres_pid && $postgres_signalled == 0 ]] &&
           IFS= read -r process_name 2>/dev/null < "/proc/$postgres_pid/comm" &&
           [[ $process_name == postgres ]]; then
            kill -INT "$postgres_pid" 2>/dev/null || :
            postgres_signalled=1
        fi
        if (( SECONDS >= deadline )); then
            for pid in "$postgres_pid" "$redis_pid"; do
                if [[ -n $pid ]] && kill -0 "$pid" 2>/dev/null; then
                    printf 'Data service PID %s exceeded its shutdown deadline.\n' "$pid" >&2
                    kill -KILL "$pid" 2>/dev/null || :
                    failed=1
                fi
            done
            break
        fi
        sleep 0.1
    done
    for pid in "$postgres_pid" "$redis_pid"; do
        if [[ -n $pid ]]; then
            wait "$pid" 2>/dev/null || :
        fi
    done
    postgres_pid=
    redis_pid=
    return "$failed"
}
