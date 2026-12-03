#!/usr/bin/env bash
# Sourced by the install entry points. Descriptor 3 is the controlling terminal.
host_error() { printf '%s\n' "$*" >&2; return 1; }

host_consent() {
  local answer
  printf '%s [y/N] ' "$1" >&3
  IFS= read -r answer <&3 && [[ ${answer,,} == y || ${answer,,} == yes ]]
}

host_root() {
  if (( EUID == 0 )); then "$@"
  elif command -v sudo >/dev/null; then sudo -- "$@"
  else host_error 'An administrator must install these dependencies (sudo is unavailable).'
  fi
}

host_compose_version_ok() {
  local version=${1#v}
  [[ $version =~ ^([0-9]+)\.([0-9]+)\.([0-9]+)(-desktop\.[0-9]+)?(\+[^[:space:]]+)?$ ]] || return 1
  local major=${BASH_REMATCH[1]} minor=${BASH_REMATCH[2]} patch=${BASH_REMATCH[3]}
  (( 10#$major > 2 || (10#$major == 2 && (10#$minor > 24 || (10#$minor == 24 && 10#$patch >= 4))) ))
}

# sg takes a single POSIX shell command. Quote each argument literally, keeping
# the install user's uid, HOME, cwd and terminal after an approved group grant.
host_run() {
  if [[ ${host_new_group:-false} == true ]]; then
    local invocation=exec argument
    for argument; do invocation+=" '${argument//\'/\'\\\'\'}'"; done
    sg docker -c "$invocation"
  else
    "$@"
  fi
}

host_prepare() {
  local mode=$1 kernel os pretty arch environment='Linux' desktop=false
  local -a packages=() required=(curl:curl python3:python3 flock:util-linux sed:sed sha256sum:coreutils)
  local item compose_version endpoint username runtime_os
  host_new_group=false
  case $mode in
    dev|source) required+=(git:git) ;;
    prod) ;;
    *) host_error "Unknown install mode: $mode"; return 1 ;;
  esac
  [[ $(uname -s) == Linux && -r /etc/os-release ]] || { host_error 'Run this installer on Linux or inside a WSL 2 Linux distribution.'; return 1; }
  os=$(. /etc/os-release; printf '%s' "$ID")
  pretty=$(. /etc/os-release; printf '%s' "${PRETTY_NAME:-$ID}")
  kernel=$(uname -r); arch=$(uname -m)
  if [[ ${kernel,,} == *microsoft* ]]; then
    [[ ${kernel,,} == *wsl2* || ${kernel,,} == *microsoft-standard* ]] || { host_error 'WSL 1 cannot run this stack. Use WSL 2.'; return 1; }
    environment='WSL 2'
    if [[ -d /mnt/wsl/docker-desktop ]]; then desktop=true; fi
  fi
  printf 'Host: %s (%s, %s)\n' "$pretty" "$arch" "$environment" >&2

  for item in "${required[@]}"; do
    if ! command -v "${item%:*}" >/dev/null; then packages+=("${item#*:}"); fi
  done
  if [[ $os == ubuntu && ! -s /etc/ssl/certs/ca-certificates.crt ]]; then packages+=(ca-certificates); fi

  local engine_package=docker.io compose_package=docker-compose-v2 build_package=docker-buildx
  if command -v dpkg-query >/dev/null && [[ $(dpkg-query -W -f='${Status}' docker-ce-cli 2>/dev/null) == 'install ok installed' ]]; then
    engine_package=docker-ce; compose_package=docker-compose-plugin; build_package=docker-buildx-plugin
  fi
  if ! command -v docker >/dev/null; then
    if $desktop; then host_error 'Enable Docker Desktop WSL integration for this distribution and reopen its terminal.'; return 1; fi
    if [[ $environment == 'WSL 2' ]]; then
      host_consent 'To use Docker Desktop, enable its WSL integration and rerun. Install a native Engine in this distribution instead?' || return 1
    fi
    packages+=("$engine_package")
  fi
  compose_version=$(docker compose version --short 2>/dev/null) || compose_version=
  if ! host_compose_version_ok "$compose_version"; then
    if $desktop; then host_error 'Update Docker Desktop and enable WSL integration to provide Compose 2.24.4 or newer.'; return 1; fi
    packages+=("$compose_package")
  fi
  if [[ $mode != prod ]] && ! docker buildx version >/dev/null 2>&1; then
    if $desktop; then host_error 'Enable the Docker Desktop Buildx plugin for source builds.'; return 1; fi
    packages+=("$build_package")
  fi

  if (( ${#packages[@]} )); then
    [[ $os == ubuntu ]] && command -v apt-get >/dev/null || {
      host_error "Automatic package installation is supported on Ubuntu. Provide these requirements and rerun: ${packages[*]}"; return 1
    }
    host_consent "Refresh apt indexes and install these missing or outdated packages from your configured repositories: ${packages[*]}?" || return 1
    host_root apt-get update && host_root env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends --no-remove "${packages[@]}" || {
      host_error 'Package installation failed. Check apt repositories, connectivity and privileges before retrying.'; return 1
    }
  fi
  for item in "${required[@]}"; do
    command -v "${item%:*}" >/dev/null || { host_error "Required command unavailable: ${item%:*}"; return 1; }
  done
  python3 -c 'import sys; sys.exit(sys.version_info < (3, 9))' || {
    host_error 'Install Python 3.9 or newer for the installation and release tools.'; return 1
  }
  compose_version=$(docker compose version --short) && host_compose_version_ok "$compose_version" || {
    host_error 'The selected Docker CLI must provide Compose 2.24.4 or newer.'; return 1
  }
  if [[ $mode != prod ]]; then docker buildx version >/dev/null || { host_error 'Buildx is required for a source build.'; return 1; }; fi

  endpoint=${DOCKER_HOST:-}
  if [[ -z $endpoint || -n ${DOCKER_CONTEXT:-} ]]; then
    endpoint=$(docker context inspect --format '{{(index .Endpoints "docker").Host}}') || return 1
  fi
  [[ $endpoint == unix://* ]] || { host_error 'Select a local Linux Engine context (including Docker Desktop), or run the installer on the Docker server.'; return 1; }
  if ! docker info >/dev/null 2>&1; then
    if ! $desktop && [[ $endpoint == unix:///var/run/docker.sock && -d /run/systemd/system ]] &&
         systemctl cat docker.service >/dev/null 2>&1 && ! systemctl is-active --quiet docker; then
      host_consent 'Start the installed Docker Engine service now?' || return 1
      host_root systemctl start docker || return 1
    fi
    if [[ $endpoint == unix:///var/run/docker.sock && -S /var/run/docker.sock && ! -w /var/run/docker.sock && $(stat -c %G /var/run/docker.sock) == docker ]]; then
      username=$(id -un)
      if [[ " $(id -nG "$username") " != *' docker '* ]]; then
        host_consent "Grant $username root-equivalent Docker access by adding this account to the docker group?" || return 1
        host_root usermod -aG docker "$username" || return 1
      fi
      host_new_group=true
      printf 'The installer will use the docker group. Sign in again for subsequent management commands.\n' >&2
    fi
  fi
  runtime_os=$(host_run docker info --format '{{.OSType}}') || {
    host_error 'Cannot access the selected Docker daemon. Check its service, socket permissions and context. In WSL, start Docker Desktop and enable integration, or start the native Engine.'; return 1
  }
  [[ $runtime_os == linux ]] || { host_error 'Select a Linux container Engine in Docker Desktop.'; return 1; }
}

host_check_project() {
  local project=$1 objects label="label=com.docker.compose.project=$1"
  [[ $project =~ ^[a-z0-9][a-z0-9_-]*$ ]] || { host_error 'Invalid Compose project name.'; return 1; }
  # Check stopped containers and retained data after compose down, too.
  objects=$(docker ps -aq --filter "$label") || return 1
  if [[ -z $objects ]]; then objects=$(docker volume ls -q --filter "$label") || return 1; fi
  if [[ -z $objects ]]; then objects=$(docker network ls -q --filter "$label") || return 1; fi
  # Compose can discover a manually provisioned volume by its canonical name
  # even when it lacks Compose labels. Reserve the data and network names, too.
  if [[ -z $objects ]]; then
    objects=$(docker volume ls -q --filter "name=^${project}_(postgres-data|attachment-data|configuration-data|restore-key|caddy-data)$") || return 1
  fi
  if [[ -z $objects ]]; then
    objects=$(docker network ls -q --filter "name=^${project}_default$") || return 1
  fi
  [[ -z $objects ]] || host_error "Docker already has resources belonging to project '$project'. Select a different project or use the existing installation."
}

host_check_port() (
  set -o pipefail
  # List mappings in a single Engine snapshot. Inspecting all container IDs in
  # a second call races with unrelated jobs that finish and remove containers.
  docker ps --format '{{.Ports}}' | python3 -c '
import ipaddress
import socket
import sys

try:
    host = ipaddress.ip_address(sys.argv[1])
    port = int(sys.argv[2])
    if not 1 <= port <= 65535:
        raise ValueError("port must be between 1 and 65535")
    for line in sys.stdin:
        for mapping in line.strip().split(", "):
            if "->" not in mapping or not mapping.endswith("/tcp"):
                continue
            published, _ = mapping.split("->", 1)
            address, ports = published.rsplit(":", 1)
            bound = ipaddress.ip_address(address.strip("[]") or "0.0.0.0")
            limits = ports.split("-")
            if int(limits[0]) <= port <= int(limits[-1]) and host.version == bound.version and (
                bound.is_unspecified or host.is_unspecified or bound == host
            ):
                raise ValueError("port already published by a Docker container")
    with socket.socket(socket.AF_INET if host.version == 4 else socket.AF_INET6) as sock:
        sock.bind((str(host), port))
except (ValueError, OSError) as exc:
    sys.exit(f"Cannot bind {sys.argv[1]} port {sys.argv[2]}: {exc}")
' "$1" "$2"
)
