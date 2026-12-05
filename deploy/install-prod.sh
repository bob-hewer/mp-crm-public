#!/usr/bin/env bash
# The shared runner handles terminal input and stages the installer modules.
set +x
set -euo pipefail
launch() {
  local runner directory=${MP_CRM_INSTALLER_DIR:-} branch= ref=main revision
  local encoded= character index LC_ALL=C
  local -a arguments=("$@")
  while (( $# )); do
    case $1 in
      --branch)
        [[ $# -ge 2 && -n $2 && $2 != -* && -z $branch ]] || {
          echo 'Expected --branch NAME once. / Укажите --branch ИМЯ один раз.' >&2
          return 2
        }
        branch=$2
        shift ;;
      --source) : ;;
      *) echo 'Usage: install-prod.sh [--branch NAME] [--source]' >&2; return 2 ;;
    esac
    shift
  done
  if [[ -z $directory && -n ${BASH_SOURCE[0]:-} && -f ${BASH_SOURCE[0]} ]]; then
    directory=$(dirname -- "${BASH_SOURCE[0]}")
  fi
  if [[ -z $branch && -n $directory && -f $directory/install-main.sh ]]; then
    bash "$directory/install-main.sh" prod "${arguments[@]}"
    return
  fi
  if [[ -n $branch ]]; then ref="refs/heads/$branch"; fi
  for ((index=0; index<${#ref}; index++)); do
    character=${ref:index:1}
    case $character in
      [a-zA-Z0-9._~-]) encoded+=$character ;;
      *) printf -v character '%%%02X' "'$character"; encoded+=$character ;;
    esac
  done
  revision=$(curl -fsSL --proto '=https' -H 'Accept: application/vnd.github.sha' "https://api.github.com/repos/bob-hewer/mp-crm-public/commits/$encoded")
  [[ $revision =~ ^[0-9a-f]{40}$ ]] || {
    echo 'Cannot resolve the installer revision. / Не удалось определить версию установщика.' >&2
    return 1
  }
  runner=$(curl -fsSL --proto '=https' "https://raw.githubusercontent.com/bob-hewer/mp-crm-public/$revision/deploy/install-main.sh")
  MP_CRM_INSTALLER_REVISION="$revision" bash -c "$runner" mp-crm-installer prod "${arguments[@]}"
}
launch "$@"
