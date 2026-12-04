#!/usr/bin/env bash
# Keep terminal I/O separate from the result so this also works in curl | bash.
# The same entry point is used before host preparation and by the Python wizard.
menu_choice() (
  local title=$1 default=$2
  shift 2
  (( $# >= 2 && $# % 2 == 0 )) || return 2
  local -a values=() labels=()
  local selected=-1 input='' key prefix arrow i columns rows width preview prompt help invalid
  while (( $# )); do
    if [[ -z $1 || -z $2 || $1 == *[[:cntrl:]]* || $2 == *[[:cntrl:]]* ]]; then return 2; fi
    if [[ -n $default && $1 == "$default" ]]; then selected=${#values[@]}; fi
    values+=("$1"); labels+=("$2"); shift 2
  done
  [[ -z $default || $selected != -1 ]] || return 2
  exec 3<>/dev/tty || return 1
  local count=${#values[@]} interactive=true
  if [[ ${TERM:-} == dumb ]]; then interactive=false; fi
  if [[ ${INSTALL_LANGUAGE:-en} == ru ]]; then
    help='↑/↓ — выбрать, Enter — подтвердить. Можно также ввести номер.'
    prompt='Выбор'; invalid='Выберите вариант из списка.'
  else
    help='↑/↓ to select, Enter to confirm. You can also type a number.'
    prompt='Choice'; invalid='Choose an option from the list.'
  fi

  # Byte length bounds the screen width of UTF-8, including wide glyphs.
  # Use a fixed selection line when a wrapped option would displace its marker.
  menu_label_fits() { local LC_ALL=C; (( ${#1} + 8 < columns )); }
  local mark_rows=$interactive
  read -r rows columns < <(stty size <&3 2>/dev/null) || { rows=0; columns=0; }
  if [[ ! $columns =~ ^[1-9][0-9]*$ ]]; then columns=80; fi
  if [[ ! $rows =~ ^[1-9][0-9]*$ ]]; then rows=24; fi
  if (( rows <= count )); then mark_rows=false; fi
  for i in "${!labels[@]}"; do
    if ! menu_label_fits "${labels[i]}"; then mark_rows=false; break; fi
  done
  width=$(( (columns - 12) / 2 ))
  if (( width < 1 )); then width=1; fi

  menu_rows() {
    local row marker
    for row in "${!values[@]}"; do
      marker=' '
      if "$mark_rows" && (( row == selected )); then marker='>'; fi
      printf '%s %d) %s\n' "$marker" "$((row + 1))" "${labels[row]}" >&3
    done
  }
  menu_mark() {
    if "$mark_rows" && (( selected >= 0 )); then
      local distance=$((count - selected))
      printf '\r\033[%dA%s\r\033[%dB' "$distance" "$1" "$distance" >&3
    fi
  }
  printf '\n%s\n' "$title" >&3
  if "$interactive"; then printf '%s\n' "$help" >&3; fi
  menu_rows
  while true; do
    preview=$input
    if ! "$mark_rows" && [[ -z $preview && $selected != -1 ]]; then preview="$((selected + 1))) ${labels[selected]}"; fi
    if (( ${#preview} > width )); then preview=${preview:0:width}…; fi
    if "$interactive"; then printf '\r\033[K' >&3; fi
    printf '%s%s: ' "$prompt" "${preview:+ [$preview]}" >&3
    if "$interactive"; then
      IFS= read -rsn1 key <&3 || return 1
      case $key in
        $'\033')
          IFS= read -rsn1 -t 0.3 prefix <&3 || continue
          [[ $prefix == '[' || $prefix == O ]] || continue
          IFS= read -rsn1 -t 0.3 arrow <&3 || continue
          [[ $arrow == A || $arrow == B ]] || continue
          menu_mark ' '
          case $arrow in
            A) if (( selected <= 0 )); then selected=$((count - 1)); else selected=$((selected - 1)); fi ;;
            B) selected=$(((selected + 1) % count)) ;;
          esac
          menu_mark '>'
          input=''; continue ;;
        $'\004') return 1 ;;
        $'\177'|$'\b') input=${input%?}; continue ;;
        ''|$'\r') ;;
        *[[:cntrl:]]*) continue ;;
        *) input+=$key; continue ;;
      esac
    else
      IFS= read -r input <&3 || return 1
    fi
    if [[ -n $input ]]; then
      # Retain short answers accepted by the original line-oriented wizard.
      case "${values[*]}:${input,,}" in
        'no yes:y'|'yes no:y'|'no yes:д'|'yes no:д') input=yes ;;
        'no yes:n'|'yes no:n'|'no yes:н'|'yes no:н') input=no ;;
        'release source:image'|'release source:latest'|'release source:latest release'|'release source:релиз'|'release source:последний релиз') input=release ;;
        'release source:исходники') input=source ;;
      esac
      selected=-1
      for i in "${!values[@]}"; do
        if [[ $input == "$((i + 1))" || ${input,,} == "${values[i],,}" || ${input,,} == "${labels[i],,}" ]]; then
          selected=$i; break
        fi
      done
    fi
    if (( selected >= 0 )); then
      if "$interactive"; then printf '\r\033[K' >&3; fi
      printf '%s\n' "${labels[selected]}" >&3
      printf '%s\n' "${values[selected]}"
      return 0
    fi
    printf '\n%s\n' "$invalid" >&3
    menu_rows
    input=''
  done
)

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then menu_choice "$@"; fi
