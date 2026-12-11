#!/bin/sh
set -eu

state=/var/lib/mpcrm
revision=$(cat /etc/mpcrm-revision)
export PATH="/usr/local/bin:$PATH"

application_ready() {
    status=$(timeout 6 mpcrm --output ndjson status) &&
        printf '%s\n' "$status" | grep -Fq '"applicationState":"ready"'
}

same_revision() {
    [ -f "$1" ] && [ "$(cat "$1")" = "$revision" ]
}

record_revision() {
    printf '%s\n' "$revision" >"$1.new"
    mv -f "$1.new" "$1"
}

# New artifact directories inherit the checkout group so host users can access
# files created by container processes with different UIDs.
prepare_storage() {
    local root=/data/mpcrm group owner name
    group=$(stat -c %g "$root")
    for name in installer files backups; do
        if [ -L "$root/$name" ]; then
            echo "Expected a directory, found a symlink at $root/$name." >&2
            return 1
        fi
        if [ -d "$root/$name" ]; then
            continue
        fi
        case "$name" in
            installer) owner=$(stat -c %u "$root") ;;
            *) owner=crm ;;
        esac
        install -d -o "$owner" -g "$group" -m 2770 "$root/$name"
    done
}

install_stack() {
    exec 9>"$state/installer.lock"
    flock -n 9 || { echo 'Another installation is in progress.' >&2; return 1; }
    prepare_storage
    command -v mpcrm >/dev/null
    mkdir -p "$state/history"
    if [ ! -e "$state/installed" ]; then
        action='First installation'
    elif same_revision "$state/installed"; then
        action='Starting installed revision'
        if same_revision "$state/serving" && application_ready; then
            action='Already running'
        fi
    elif [ -e "$state/history/$revision" ]; then
        echo 'Rollback is unavailable for this development version.' >&2
        return 1
    else
        action='Updating installed revision'
    fi
    echo "$action ($revision)."
    record_revision "$state/requested"
    # Compose gates server startup on authenticated PostgreSQL and Redis checks.
    # Require the requested server revision to answer on the control socket.
    deadline=$(( $(date +%s) + 120 ))
    until same_revision "$state/serving" && application_ready && sh /opt/mpcrm/probe-proxy.sh proxy; do
        if [ "$(date +%s)" -ge "$deadline" ]; then
            echo 'Timed out waiting for the requested server and proxy.' >&2
            return 1
        fi
        sleep 1
    done
    mpcrm status
    touch "$state/history/$revision"
    record_revision "$state/installed"
    echo 'Development stack ready.'
}

stop_server() {
    # go run starts a child executable. Ask that daemon to drain its requests.
    trap '' TERM INT
    timeout 35 mpcrm shutdown || kill -TERM "$app_pid" 2>/dev/null || :
    wait "$app_pid" || :
    exit 0
}

run_server() {
    deadline=$(( $(date +%s) + 120 ))
    until same_revision "$state/requested"; do
        if [ -e "$state/history/$revision" ] && ! same_revision "$state/installed"; then
            echo 'Rollback is unavailable for this development version.' >&2
            return 1
        fi
        if [ "$(date +%s)" -ge "$deadline" ]; then
            echo 'Installer did not approve this revision.' >&2
            return 1
        fi
        sleep 1
    done
    # Keep the database identity across server and PostgreSQL container replacement.
    export XDG_STATE_HOME="$state/statehome"
    witness="$XDG_STATE_HOME/mpcrm/sessions"
    install -d -m 0755 "$XDG_STATE_HOME" "$XDG_STATE_HOME/mpcrm"
    install -d -o crm -g crm -m 0700 "$witness"
    if [ -e "$state/installed" ]; then
        touch "$witness/installed"
    fi
    record_revision "$state/serving"
    mpcrm start &
    app_pid=$!
    trap stop_server TERM INT
    wait "$app_pid"
}

case ${1:-} in
    install) umask 0007; install_stack ;;
    server) umask 0007; run_server ;;
    health) application_ready ;;
    *) echo 'Expected install, server or health.' >&2; exit 2 ;;
esac
