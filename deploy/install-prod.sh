#!/usr/bin/env bash
# The shared runner handles terminal input and stages the installer modules.
set +x
set -euo pipefail
launch() {
  local runner directory=${MP_CRM_INSTALLER_DIR:-}
  if [[ -z $directory && -n ${BASH_SOURCE[0]:-} && -f ${BASH_SOURCE[0]} ]]; then
    directory=$(dirname -- "${BASH_SOURCE[0]}")
  fi
  if [[ -n $directory && -f $directory/install-main.sh ]]; then
    bash "$directory/install-main.sh" prod "$@"
  else
    runner=$(curl -fsSL --proto '=https' https://raw.githubusercontent.com/bob-hewer/mp-crm-public/main/deploy/install-main.sh)
    bash -c "$runner" mp-crm-installer prod "$@"
  fi
}
launch "$@"
