#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077
mode=${1:-}
case $mode in prod|source|dev) shift ;; *) echo 'Expected prod or dev.' >&2; exit 2 ;; esac
branch=
while (( $# )); do
  case $1 in
    --branch)
      [[ $# -ge 2 && -n $2 && $2 != -* && -z $branch ]] || {
        echo 'Expected --branch NAME once. / Укажите --branch ИМЯ один раз.' >&2
        exit 2
      }
      branch=$2
      shift ;;
    --source) [[ $mode == prod || $mode == source ]] || exit 2; mode=source ;;
    *) echo 'Unknown installer argument. / Неизвестный параметр установщика.' >&2; exit 2 ;;
  esac
  shift
done
if [[ -n $branch && $mode == prod ]]; then mode=source; fi
revision=${MP_CRM_INSTALLER_REVISION:-}
if [[ -z ${BASH_SOURCE[0]:-} ]]; then
  temporary=$(mktemp -d)
  trap 'rm -rf -- "$temporary"' EXIT
  if [[ -z $revision ]]; then
    # Direct piped calls normally use main; --branch selects an exact branch.
    ref=main
    if [[ -n $branch ]]; then ref="refs/heads/$branch"; fi
    encoded=$(
      LC_ALL=C
      for ((index=0; index<${#ref}; index++)); do
        character=${ref:index:1}
        case $character in
          [a-zA-Z0-9._~-]) printf '%s' "$character" ;;
          *) printf '%%%02X' "'$character" ;;
        esac
      done
    )
    revision=$(curl -fsSL --proto '=https' -H 'Accept: application/vnd.github.sha' "https://api.github.com/repos/bob-hewer/mp-crm-public/commits/$encoded")
  fi
  [[ $revision =~ ^[0-9a-f]{40}$ ]] || { echo 'Cannot resolve the installer revision. / Не удалось определить версию установщика.' >&2; exit 1; }
  modules=(install-main.sh install-host.sh install-menu.sh install.py install_i18n.py release.py)
  if [[ $mode == prod ]]; then
    mkdir "$temporary/go-production"
    modules+=(go-production/compose.yaml go-backup.py crm.sh INSTALL.md)
  fi
  for file in "${modules[@]}"; do
    curl -fsSL --proto '=https' "https://raw.githubusercontent.com/bob-hewer/mp-crm-public/$revision/deploy/$file" -o "$temporary/$file"
  done
  arguments=("$mode")
  if [[ -n $branch ]]; then arguments+=(--branch "$branch"); fi
  MP_CRM_INSTALLER_REVISION="$revision" bash "$temporary/install-main.sh" "${arguments[@]}"
  exit
fi
directory=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
source "$directory/install-menu.sh"
source "$directory/install-host.sh"
exec 3<>/dev/tty || { echo 'Open an interactive terminal. / Откройте интерактивный терминал.' >&2; exit 1; }
INSTALL_LANGUAGE=$(menu_choice 'Language / Язык' en en 'English' ru 'Русский')
export INSTALL_LANGUAGE
host_prepare "$mode"
host_run python3 "$directory/install.py" "$mode" "$branch" "$revision"
