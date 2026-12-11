#!/usr/bin/env bash
set -euo pipefail
source /opt/mpcrm/data-services.sh

state=/var/lib/mpcrm
revision=$(cat /etc/mpcrm-revision)

check_environment() {
    : "${DB_NAME:?Set DB_NAME in the root .env}" "${DB_USER:?Set DB_USER in the root .env}"
    : "${DB_PASSWORD:?Set DB_PASSWORD in the root .env}" "${REDIS_PASSWORD:?Set REDIS_PASSWORD in the root .env}"
    if ! command -v mpcrm >/dev/null; then
        install -m 0755 /opt/mpcrm/mpcrm /usr/local/bin/mpcrm
        export PATH="/usr/local/bin:$PATH"
    fi
    [[ $(command -v mpcrm) == /usr/local/bin/mpcrm ]]
}

application_ready() {
    local status
    status=$(timeout 6 mpcrm --output ndjson status) &&
        [[ $status == *'"applicationState":"ready"'* ]]
}

same_revision() {
    [[ -f $1 && $(<"$1") == "$revision" ]]
}

record_revision() {
    printf '%s\n' "$revision" >"$1.new"
    mv -f "$1.new" "$1"
}

install_stack() {
    exec 9>"$state/installer.lock"
    flock -n 9 || { echo 'Another installation is in progress.' >&2; return 1; }
    mkdir -p "$state/history"
    local action
    if [[ ! -e $state/installed ]]; then
        action='First installation'
    elif same_revision "$state/installed"; then
        action='Starting installed revision'
        if same_revision "$state/serving" && application_ready && data_services_ready backend; then
            action='Already running'
        fi
    elif [[ -e $state/history/$revision ]]; then
        echo 'Rollback is unavailable for this development version.' >&2
        return 1
    else
        action='Updating installed revision'
    fi
    echo "$action ($revision)."
    record_revision "$state/requested"
    # The backend owns all three processes. Never accept readiness from an
    # older container during Compose replacement.
    local deadline=$((SECONDS + 120))
    until same_revision "$state/serving" && application_ready && data_services_ready backend; do
        if (( SECONDS >= deadline )); then
            echo 'Timed out waiting for the requested backend and data services.' >&2
            return 1
        fi
        sleep 1
    done
    mpcrm status
    touch "$state/history/$revision"
    record_revision "$state/installed"
    echo 'Development stack ready.'
}

backend() {
    local deadline=$((SECONDS + 120))
    until same_revision "$state/requested"; do
        if [[ -e $state/history/$revision ]] && ! same_revision "$state/installed"; then
            echo 'Rollback is unavailable for this development version.' >&2
            return 1
        fi
        if (( SECONDS >= deadline )); then
            echo 'Installer did not approve this revision.' >&2
            return 1
        fi
        sleep 1
    done
    trap cleanup_backend EXIT
    trap 'exit 0' TERM INT
    start_data_services
    wait_data_services
    record_revision "$state/serving"
    mpcrm start &
    app_pid=$!
    local exited result=0
    wait -n -p exited "$app_pid" "$postgres_pid" "$redis_pid" || result=$?
    if [[ $exited != "$app_pid" ]]; then
        echo 'A data service exited while the backend was running.' >&2
        return 1
    fi
    return "$result"
}

cleanup_backend() {
    set +e
    if [[ -n ${app_pid:-} ]] && kill -0 "$app_pid" 2>/dev/null; then
        timeout 35 mpcrm shutdown || kill -TERM "$app_pid" 2>/dev/null
        wait "$app_pid"
    fi
    stop_data_services
}

case ${1:-} in
    install) check_environment; install_stack ;;
    backend) check_environment; backend ;;
    health) data_services_ready && application_ready ;;
    *) echo 'Expected install, backend or health.' >&2; exit 2 ;;
esac
