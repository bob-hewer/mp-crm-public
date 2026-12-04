#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077
if [[ -z ${BASH_SOURCE[0]:-} ]]; then
  temporary=$(mktemp -d)
  trap 'rm -rf -- "$temporary"' EXIT
  revision=$(curl -fsSL --proto '=https' -H 'Accept: application/vnd.github.sha' https://api.github.com/repos/bob-hewer/mp-crm-public/commits/main)
  [[ $revision =~ ^[0-9a-f]{40}$ ]] || { echo 'Cannot resolve the installer revision. / Не удалось определить версию установщика.' >&2; exit 1; }
  for file in install-main.sh install-host.sh install-menu.sh install.py install_i18n.py release.py; do
    curl -fsSL --proto '=https' "https://raw.githubusercontent.com/bob-hewer/mp-crm-public/$revision/deploy/$file" -o "$temporary/$file"
  done
  bash "$temporary/install-main.sh" "$@"
  exit
fi
directory=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
source "$directory/install-menu.sh"
source "$directory/install-host.sh"
exec 3<>/dev/tty || { echo 'Open an interactive terminal. / Откройте интерактивный терминал.' >&2; exit 1; }
INSTALL_LANGUAGE=$(menu_choice 'Language / Язык' en en 'English' ru 'Русский')
export INSTALL_LANGUAGE
mode=$1
shift
if [[ $mode == prod && $# == 1 && $1 == --source ]]; then
  mode=source
  shift
fi
if (( $# )); then
  host_text 'Only the production installer accepts --source.\n' 'Параметр --source доступен только для установки production.\n' >&2
  exit 2
fi
if [[ $mode == prod ]]; then
  distribution=$(menu_choice "$(host_text 'Installation source' 'Источник установки')" release \
    release "$(host_text 'Published release' 'Опубликованный релиз')" \
    source "$(host_text 'Build from source' 'Сборка из исходников')")
  if [[ $distribution == source ]]; then mode=source; fi
fi
host_prepare "$mode"
host_run python3 "$directory/install.py" "$mode"
