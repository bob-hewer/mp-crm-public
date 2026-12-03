#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077
if [[ -z ${BASH_SOURCE[0]:-} ]]; then
  temporary=$(mktemp -d)
  trap 'rm -rf -- "$temporary"' EXIT
  revision=$(curl -fsSL --proto '=https' -H 'Accept: application/vnd.github.sha' https://api.github.com/repos/bob-hewer/mp-crm-public/commits/main)
  [[ $revision =~ ^[0-9a-f]{40}$ ]] || { echo 'Cannot resolve the installer revision.' >&2; exit 1; }
  for file in install-main.sh install-host.sh install.py release.py; do
    curl -fsSL --proto '=https' "https://raw.githubusercontent.com/bob-hewer/mp-crm-public/$revision/deploy/$file" -o "$temporary/$file"
  done
  bash "$temporary/install-main.sh" "$@"
  exit
fi
directory=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
source "$directory/install-host.sh"
exec 3<>/dev/tty || { echo 'Installation requires an interactive terminal.' >&2; exit 1; }
mode=$1
shift
[[ $# == 0 ]] || { echo 'The interactive installer takes no arguments.' >&2; exit 2; }
if [[ $mode == prod ]]; then
  printf 'Production distribution (image/source) [image]: ' >&3
  IFS= read -r distribution <&3
  case ${distribution:-image} in
    source) mode=source ;;
    image) ;;
    *) echo 'Choose image or source.' >&2; exit 2 ;;
  esac
fi
host_prepare "$mode"
host_run python3 "$directory/install.py" "$mode"
