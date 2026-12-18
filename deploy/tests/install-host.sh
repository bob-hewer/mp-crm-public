#!/usr/bin/env bash
# Host preflight contract. Docker responses model a Desktop port forward where the
# Linux client cannot detect a published port by binding its own network socket.
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/../install-host.sh"

must_fail() {
  if "$@" >/dev/null 2>&1; then
    printf 'Expected failure from %s\n' "$1" >&2
    exit 1
  fi
}

expect_status() {
  local expected=$1 status=0
  shift
  "$@" >/dev/null 2>&1 || status=$?
  if (( status != expected )); then
    printf '%s returned %d (expected %d)\n' "$1" "$status" "$expected" >&2
    return 1
  fi
}

docker() {
  local pattern
  case "$1 $2" in
    'ps --format')
      [[ ${BROKEN_DAEMON:-0} == 0 ]] || return 1
      printf '%s\n' "$published_ports"
      ;;
    'ps -aq'|'volume ls'|'network ls')
      [[ ${BROKEN_DAEMON:-0} == 0 ]] || return 1
      local filter=${!#}
      if [[ $filter == 'label=com.docker.compose.project=occupied' && $1 == volume ]]; then echo old-volume; fi
      if [[ $filter == 'label=com.docker.compose.project=stopped' && $1 == ps ]]; then echo stopped-container; fi
      if [[ $filter == name=* ]]; then
        pattern=${filter#name=}
        if [[ $1 == volume && ${VOLUME_NAME:-} =~ $pattern ]]; then echo "$VOLUME_NAME"; fi
        if [[ $1 == network && unlabellednetwork_default =~ $pattern ]]; then echo unlabellednetwork_default; fi
      fi
      ;;
    *) echo "Unexpected command: $*" >&2; return 2 ;;
  esac
}

host_check_project available
expect_status 2 host_check_project occupied
expect_status 2 host_check_project stopped
for volume in postgres-data redis-data state install-state control caddy-data caddy-config; do
  VOLUME_NAME="mp-crm_${volume}" expect_status 2 host_check_project mp-crm
done
VOLUME_NAME=mp-crm-2_state host_check_project mp-crm
VOLUME_NAME=mp-crm_state-old host_check_project mp-crm
expect_status 2 host_check_project unlabellednetwork
expect_status 1 host_check_project 'invalid value'
BROKEN_DAEMON=1 expect_status 1 host_check_project available
published_ports=
free_port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
host_check_port 127.0.0.1 "$free_port"
BROKEN_DAEMON=1 expect_status 1 host_check_port 127.0.0.1 "$free_port"
published_ports='8080/tcp, 0.0.0.0:33331-33332->3300-3301/tcp, [::]:33331->3300/tcp
127.0.0.1:33333->8080/tcp, 127.0.0.1:3200->80/tcp'
expect_status 2 host_check_port 127.0.0.1 33331
expect_status 2 host_check_port 127.0.0.1 33332
expect_status 2 host_check_port 127.0.0.1 33333
expect_status 2 host_check_port 127.0.0.1 3200
expect_status 1 host_check_port 127.0.0.1 65536
expect_status 1 host_check_port 'bad-bind-address' "$free_port"

host_compose_version_ok 2.24.4
host_compose_version_ok v5.5.1
host_compose_version_ok v2.39.2-desktop.1
must_fail host_compose_version_ok 2.24.3
must_fail host_compose_version_ok v2.24.4-rc.1
printf 'Installer host checks passed.\n'
