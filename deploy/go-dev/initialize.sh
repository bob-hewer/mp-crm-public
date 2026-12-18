#!/bin/sh
# Shared by the development entrypoint and the release's one-shot client.
set -eu

application_ready() {
    status=$(timeout 6 mpcrm --output ndjson status) &&
        printf '%s\n' "$status" | grep -Fq '"applicationState":"ready"'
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

initialize_application() {
    # The release proxy waits for this command to exit. Only development
    # coordinates a source revision and verifies a running proxy here.
    deadline=$(( $(date +%s) + 120 ))
    pending=
    migrated=false
    while :; do
        proxy_result=
        if [ "$1" = development ] && ! same_revision "$state/serving"; then
            stage='the server to accept the requested revision'
            services='db redis server'
        elif ! application_ready; then
            case "$status" in
                *'"applicationState":"migration_required"'*)
                    if [ "$migrated" = true ]; then
                        migration_help
                        return 1
                    fi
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
                    migrated=true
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
        elif [ "$1" = development ] && ! proxy_result=$(sh /opt/mpcrm/probe-proxy.sh proxy); then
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
    if [ "$1" = development ]; then
        echo 'Browser API reached through the proxy (HTTP 401).'
    fi
    # Process readiness alone does not establish that the daemon's own
    # connections still work. Check them before recording the installation.
    check_installation status
    check_installation postgres status
    check_installation redis status
    metadata_revision=$(check_installation metadata status)
    echo "Metadata revision: $metadata_revision"
}

if [ "${1:-}" = production ]; then
    initialize_application production
fi
