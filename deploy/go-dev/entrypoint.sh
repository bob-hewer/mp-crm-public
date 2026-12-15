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
    local root=/data/mpcrm group host_owner owner name path mode
    if [ -L "$root" ] || [ ! -d "$root" ]; then
        echo "Expected a storage directory at $root." >&2
        return 1
    fi
    group=$(stat -c %g "$root")
    host_owner=$(stat -c %u "$root")
    # Visit parents first and refuse symlinks before touching a descendant.
    for name in installer custom custom/metadata custom/metadata/definition custom/metadata/definition/objects custom/metadata/definition/catalogs custom/metadata/acl custom/metadata/acl/objects custom/metadata/acl/admin custom/metadata/acl/files files backups storage; do
        path="$root/$name"
        if [ -L "$path" ] || { [ -e "$path" ] && [ ! -d "$path" ]; }; then
            echo "Expected a directory at $path." >&2
            return 1
        fi
        case "$name" in
            custom|custom/metadata|custom/metadata/definition)
                owner=$host_owner
                mode=2755 ;;
            custom/metadata/definition/objects|custom/metadata/definition/catalogs|custom/metadata/acl|custom/metadata/acl/objects|custom/metadata/acl/admin|custom/metadata/acl/files)
                # The daemon publishes per-object definitions and ACL overrides here.
                owner=crm
                mode=2770 ;;
            storage) owner=crm; mode=0700 ;;
            *)
                [ ! -d "$path" ] || continue
                mode=2770
                case "$name" in
                    installer) owner=$host_owner ;;
                    *) owner=crm ;;
                esac ;;
        esac
        # A checkout may already contain these directories with the host's umask.
        # Set only the directory itself; leave existing documents and subtrees alone.
        if [ ! -d "$path" ]; then
            mkdir "$path"
        fi
        chown "$owner:$group" "$path"
        chmod "$mode" "$path"
    done
}

check_installation() {
    if ! timeout 6 mpcrm "$@"; then
        echo "Installation check failed: mpcrm $*. Check: docker compose logs server db redis" >&2
        return 1
    fi
}

migration_help() {
    echo 'Installation has not been confirmed. Check docker compose logs server install.' >&2
    timeout 6 mpcrm status >&2 || :
    echo 'Inspect with docker compose exec server mpcrm migrate status.' >&2
    echo 'After correcting the error, run docker compose exec server mpcrm migrate --start for a pending migration.' >&2
    echo 'If migration already succeeded (start_pending), run docker compose exec server mpcrm maintenance leave.' >&2
    echo 'When ready, rerun bash scripts/dev/test-up.sh to finish installation checks.' >&2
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
    pending=
    while :; do
        proxy_result=
        if ! same_revision "$state/serving"; then
            stage='the server to accept the requested revision'
            services='db redis server'
        elif ! application_ready; then
            case "$status" in
                *'"applicationState":"migration_required"'*)
                    echo 'Checking pending installation changes through mpcrm migrate status.'
                    if ! migration=$(timeout 95 mpcrm migrate status) || [ "$migration" != required ]; then
                        migration_help
                        return 1
                    fi
                    echo 'Applying installation migrations through mpcrm migrate --start.'
                    if ! timeout 195 mpcrm migrate --start; then
                        migration_help
                        return 1
                    fi
                    deadline=$(( $(date +%s) + 120 ))
                    continue ;;
                *'"applicationState":"migration_failed"'*|*'"applicationState":"start_pending"'*)
                    migration_help
                    return 1 ;;
                *'"applicationState":"maintenance"'*|*'"applicationState":"maintenance_failed"'*|*'"applicationState":"draining"'*)
                    echo 'Manual maintenance in progress. The installer cannot resume the application.' >&2
                    timeout 6 mpcrm status >&2 || :
                    echo 'After maintenance, resume manually and rerun bash scripts/dev/test-up.sh.' >&2
                    return 1 ;;
            esac
            stage='the Go control socket to report ready'
            services='server db redis'
        elif ! proxy_result=$(sh /opt/mpcrm/probe-proxy.sh proxy); then
            stage='HTTP 401 from /api/web/iam/session through the proxy'
            services='proxy web server'
        else
            break
        fi
        if [ "$pending" != "$stage" ]; then
            echo "Waiting for $stage."
            pending=$stage
        fi
        if [ "$(date +%s)" -ge "$deadline" ]; then
            echo "Timed out waiting for $stage. Run docker compose logs $services" >&2
            if [ -n "$proxy_result" ]; then
                echo "$proxy_result" >&2
            else
                timeout 6 mpcrm status >&2 || :
            fi
            return 1
        fi
        sleep 1
    done
    echo 'Browser API reached through the proxy (HTTP 401).'
    # Process readiness alone does not establish that the daemon's own
    # connections still work. Check them before recording the installation.
    check_installation status
    check_installation postgres status
    check_installation redis status
    metadata_revision=$(check_installation metadata status)
    echo "Metadata revision: $metadata_revision"
    # Storage has its own recovery policy. Report health on first install
    # without blocking recovery or probing cloud providers on every restart.
    if [ ! -e "$state/installed" ]; then
        timeout 8 mpcrm storage status || echo 'Storage report unavailable. Run mpcrm storage status.' >&2
    fi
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
    install -d -o crm -g crm -m 0700 "$witness" "$XDG_STATE_HOME/mpcrm/metadata" \
        "$XDG_STATE_HOME/mpcrm/filestore" "$XDG_STATE_HOME/mpcrm/webhooks"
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
