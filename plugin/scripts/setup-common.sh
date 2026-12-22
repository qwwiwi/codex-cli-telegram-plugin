# Shared by the Linux installer and updater.

readonly setup_codex_min_version=0.177.1
readonly setup_codex_version_pattern='[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?'
readonly setup_codex_upgrade_command='npm install -g @openai/codex@latest'

setup_fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

setup_prerequisites() {
  [[ $(uname -s) == Linux ]] || setup_fail 'Установщик рассчитан на Linux с systemd.'
  (( EUID != 0 )) || setup_fail 'Подключись под обычным пользователем, который будет запускать бота.'
  export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"
  local tool
  for tool in bun git flock "$@"; do
    command -v "$tool" >/dev/null || setup_fail "Не найдена команда $tool. Подготовь зависимости по INSTALL-WITH-AGENT.md."
  done
  setup_bun=$(command -v bun)
}

setup_lock() {
  local lock
  lock=$(git -C "$setup_repo" rev-parse --path-format=absolute --git-path krotov-setup.lock) ||
    setup_fail 'Нужна рабочая копия, скачанная через git clone.'
  exec 9>"$lock"
  flock -n 9 || setup_fail 'Другой установщик или обновление уже работает с этой копией.'
}

setup_codex_version() {
  local output
  output=$("$1" --version 2>/dev/null) || return 1
  [[ $output =~ ^codex-cli[[:blank:]]+($setup_codex_version_pattern)(\+[0-9A-Za-z.-]+)?$ ]] || return 1
  printf '%s\n' "${BASH_REMATCH[1]}"
}

setup_codex_older() {
  [[ $1 != "$2" ]] || return 1
  # With version sort, "~" makes a prerelease sort before the corresponding release.
  local prerelease='~'
  printf '%s\n' "${1/-/$prerelease}" "${2/-/$prerelease}" | LC_ALL=C sort -V -C 2>/dev/null
}

setup_check_codex_min_version() {
  local installed
  if installed=$(setup_codex_version codex) && setup_codex_older "$installed" "$setup_codex_min_version"; then
    printf 'Внимание: Codex CLI %s старее минимальной версии %s. Если Codex установлен через npm, обнови его командой %s.\n' \
      "$installed" "$setup_codex_min_version" "$setup_codex_upgrade_command" >&2
  fi
}

setup_codex_update_warning() {
  printf 'Внимание: Не удалось обновить Codex CLI. %s Обновление моста продолжается.\n' "$1" >&2
}

setup_skip_codex_update_for_bot() (
  cd -- "$setup_repo/plugin" || return 1
  "$setup_bun" --no-env-file --env-file="$1" -e '
    import { readFileSync } from "node:fs"
    import { homedir } from "node:os"
    import { join } from "node:path"
    const state = process.env.TELEGRAM_STATE_DIR ?? join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "krotov-plugin")
    try {
      const { phase } = JSON.parse(readFileSync(join(state, "codex-update.json"), "utf8"))
      process.exitCode = phase === "staging" || phase === "switching" ? 0 : 1
    } catch { process.exitCode = 1 }
  ' 2>/dev/null || return 1
  printf '%s\n' 'Обновление Codex CLI пропущено. Дождись завершения /update codex в Telegram.'
)

setup_codex_npm() {
  local seconds=$1
  shift
  if command -v timeout >/dev/null; then
    timeout --kill-after=5 "$seconds" npm "$@"
  else
    npm "$@"
  fi
}

# FD 3 returns the recovery hint to update.sh. The subshell releases the prefix lock on return.
setup_update_codex() (
  local codex_bin codex_target home_dir prefix package installed latest updated compare_status codex_lock
  local npm_stderr npm_error npm_status=0
  if setup_skip_codex_update_for_bot "$1"; then return 0; fi
  if ! codex_bin=$(command -v codex) ||
     ! home_dir=$(realpath -e -- "$HOME" 2>/dev/null) ||
     ! prefix=$(realpath -e -- "$(dirname -- "$(dirname -- "$codex_bin")")" 2>/dev/null) ||
     [[ $prefix != "$home_dir/"* ]] ||
     ! package=$(realpath -e -- "$prefix/lib/node_modules/@openai/codex" 2>/dev/null) ||
     [[ $package != "$prefix/lib/node_modules/@openai/codex" || ! -d $package ]] ||
     ! codex_target=$(realpath -e -- "$codex_bin" 2>/dev/null) ||
     [[ -L $codex_bin && $codex_target != "$package/"* ]]; then
    printf '%s\n' 'Codex CLI установлен не через npm в домашней папке – обнови его тем способом, которым ставил.'
    return 0
  fi
  # Different bridge checkouts can share the same Codex CLI.
  if ! { exec {codex_lock}<"$prefix"; } 2>/dev/null || ! flock -n "$codex_lock" 2>/dev/null; then
    setup_codex_update_warning 'Не удалось заблокировать папку установки. Попробуй позже.'
    return 0
  fi
  if ! installed=$(setup_codex_version "$codex_bin"); then
    setup_codex_update_warning 'Команда codex --version не вернула версию.'
    return 0
  fi
  if ! npm_stderr=$(mktemp); then
    setup_codex_update_warning 'Не удалось создать временный файл для вывода npm.'
    return 0
  fi
  trap 'rm -f -- "$npm_stderr"' EXIT
  printf '%s\n' 'Проверяю Codex CLI…'
  if ! latest=$(setup_codex_npm 60 view @openai/codex version 2>"$npm_stderr") || [[ ! $latest =~ ^$setup_codex_version_pattern$ ]]; then
    npm_error=$(tail -n 1 -- "$npm_stderr")
    setup_codex_update_warning "Не удалось узнать последнюю версию через npm. Проверь, что npm доступен и есть доступ к реестру.${npm_error:+ $npm_error}"
    return 0
  fi
  setup_codex_older "$installed" "$latest" || {
    compare_status=$?
    if (( compare_status != 1 )); then setup_codex_update_warning 'Не удалось сравнить версии.'; fi
    return 0
  }
  if setup_skip_codex_update_for_bot "$1"; then return 0; fi
  setup_codex_npm 600 install -g --prefix "$prefix" "@openai/codex@$latest" >/dev/null 2>"$npm_stderr" || npm_status=$?
  updated=$(setup_codex_version "$codex_bin") || updated=''
  if [[ -n $updated && $updated != "$installed" ]]; then
    printf 'Сейчас установлен Codex CLI %s. Чтобы вернуть версию %s, выполни: npm install -g --prefix %q @openai/codex@%s\n' \
      "$updated" "$installed" "$prefix" "$installed" >&3
  fi
  if (( npm_status != 0 )) || [[ $updated != "$latest" ]]; then
    npm_error=$(tail -n 1 -- "$npm_stderr")
    setup_codex_update_warning "Проверь codex --version. Для ручного обновления через npm выполни $setup_codex_upgrade_command.${npm_error:+ $npm_error}"
    return 0
  fi
  printf 'Codex CLI обновлён: %s → %s. Краткоживущие процессы Codex сразу используют новую версию. Когда бот свободен, перезапусти его с --restart, чтобы основной процесс Codex тоже обновился.\n' "$installed" "$updated"
)

setup_clear_bridge_env() {
  local name
  for name in ${!TELEGRAM_@} ${!KROT_CODEX_@} LOORE_API_KEY GROQ_API_KEY; do
    unset -v "$name"
  done
}

setup_private_file() {
  [[ -f $1 && ! -L $1 && -O $1 && -r $1 ]] ||
    setup_fail 'Нужен обычный читаемый файл текущего пользователя без символической ссылки.'
  local mode
  mode=$(stat -c '%a' -- "$1")
  (( (8#$mode & 077) == 0 )) || setup_fail 'Закрой доступ других пользователей к файлу через chmod 600.'
}

setup_valid_unit_name() {
  [[ $1 =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,239}\.service$ ]]
}

setup_read_unit_name() {
  local name=''
  if [[ -e $1 ]]; then
    name=$("$setup_bun" --no-env-file --env-file="$1" -e 'process.stdout.write(process.env.KROT_CODEX_SERVICE_NAME ?? "")') || return 1
  fi
  name=${name:-krotov-telegram.service}
  setup_valid_unit_name "$name" || setup_fail 'Некорректное имя службы в KROT_CODEX_SERVICE_NAME. Укажи --service-name NAME.'
  printf '%s\n' "$name"
}

setup_same_checkout() {
  [[ $1 == /* && $(realpath -m -- "$1") == "$setup_repo/plugin" ]]
}

setup_clean_checkout() {
  local changes
  changes=$(git status --porcelain --untracked-files=normal) || return 1
  [[ -z $changes ]]
}

# The last step of install.sh and update.sh. Prints a banner and returns 3 when an administrator
# must still act (a stale root launcher, a sandbox that runs nothing); see setup-final-check.ts.
setup_final_check() {
  local code=0
  "$setup_bun" --no-env-file --env-file="$1" "$setup_repo/plugin/scripts/setup-final-check.ts" || code=$?
  if (( code != 0 && code != 3 )); then
    printf '%s\n' 'Итоговая проверка не выполнилась. Запусти bun run doctor в папке plugin и проверь /doctor в Telegram.' >&2
    code=1
  fi
  return "$code"
}

setup_install_deps() {
  "$setup_bun" install --frozen-lockfile --ignore-scripts
}
