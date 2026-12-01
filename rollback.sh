#!/usr/bin/env bash
# Rolls this copy back to an older commit (docs/design/single-session.md 8.5).
# update.sh only fast-forwards, so it never moves a copy back; this script does it explicitly:
# drained inbox -> service stopped (no Telegram or webhook ingress) -> drained again -> state backup ->
# a local branch at the old commit -> dependencies -> service started. State files are never deleted
# or edited; the guest log is checked to be intact.
set +x
set -euo pipefail
umask 077
unset TELEGRAM_BOT_TOKEN

setup_repo=$(cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
source "$setup_repo/plugin/scripts/setup-common.sh"
setup_clear_bridge_env

target_ref=''
state_dir=''
dry_run=0
while (( $# )); do
  case $1 in
    --to) shift; (( $# )) || setup_fail 'После --to укажи коммит, например a59fb02.'; target_ref=$1 ;;
    --state-dir) shift; (( $# )) || setup_fail 'После --state-dir укажи каталог состояния.'; state_dir=$1 ;;
    --dry-run) dry_run=1 ;;
    -h|--help)
      printf '%s\n' 'Использование: ./rollback.sh --to <коммит> [--state-dir <каталог>] [--dry-run]' \
        'Возвращает эту копию на старый коммит: проверяет, что очередь пуста, останавливает службу,' \
        'сохраняет архив каталога состояния, переключает копию на ветку rollback/<коммит> и запускает службу.'
      exit 0 ;;
    *) setup_fail 'Неизвестный параметр. Посмотри ./rollback.sh --help.' ;;
  esac
  shift
done
[[ -n $target_ref ]] || setup_fail 'Укажи коммит: ./rollback.sh --to a59fb02.'

if (( dry_run )); then
  printf '%s\n' 'План: проверить пустую очередь, остановить службу, проверить очередь ещё раз, сохранить архив каталога состояния,' \
    'переключить копию на ветку rollback/<коммит>, установить зависимости и запустить службу. Файлы состояния не удаляются.'
  exit 0
fi

setup_prerequisites tar
setup_lock
cd "$setup_repo"
setup_clean_checkout || setup_fail 'Есть локальные изменения или новые файлы. Сохрани их перед откатом.'
env_file=$setup_repo/plugin/.env
[[ -f $env_file ]] || setup_fail 'Нет plugin/.env: эта копия не установлена.'
setup_private_file "$env_file"
unit=krotov-telegram.service

target=$(git rev-parse --verify --quiet "$target_ref^{commit}") || setup_fail 'Коммит для отката не найден в этой копии.'
old=$(git rev-parse --verify HEAD)
[[ $target != "$old" ]] || setup_fail 'Копия уже на этом коммите.'
previous=$(git symbolic-ref --quiet --short HEAD) || previous=$old
branch=rollback/${target:0:12}
if git rev-parse --verify --quiet "refs/heads/$branch" >/dev/null; then
  [[ $(git rev-parse "refs/heads/$branch") == "$target" ]] ||
    setup_fail "Ветка $branch уже есть и указывает на другой коммит. Разберись с ней вручную."
fi

# The state directory: --state-dir, else TELEGRAM_STATE_DIR from plugin/.env (read as one line, never printed),
# else the bridge default.
if [[ -z $state_dir ]]; then
  state_dir=$(sed -n 's/^TELEGRAM_STATE_DIR=//p' "$env_file" | tail -n 1)
  state_dir=${state_dir%\"}
  state_dir=${state_dir#\"}
  [[ $state_dir != '~/'* ]] || state_dir=$HOME/${state_dir#'~/'}
  [[ -n $state_dir ]] || state_dir=${XDG_STATE_HOME:-$HOME/.local/state}/krotov-plugin
fi
[[ -d $state_dir && ! -L $state_dir ]] || setup_fail 'Каталог состояния не найден. Укажи его через --state-dir.'
inbox=$state_dir/codex-inbox.json
guests=$state_dir/codex-guests.log

# Drained: no running or claimed turn, no follow-up, nothing queued, no album, no old side job.
drained() {
  [[ -f $inbox ]] || return 0
  KROT_ROLLBACK_INBOX=$inbox "$setup_bun" --no-env-file -e '
    const state = JSON.parse(require("node:fs").readFileSync(process.env.KROT_ROLLBACK_INBOX, "utf8"))
    const busy = state.active || state.followUp || (state.ready ?? []).length ||
      Object.keys(state.albums ?? {}).length || Object.keys(state.sides ?? {}).length
    process.exit(busy ? 1 : 0)'
}

service_bound() {
  local directory
  command -v systemctl >/dev/null || return 1
  directory=$(systemctl --user show --property=WorkingDirectory --value "$unit") || return 1
  [[ $directory == "$setup_repo/plugin" ]]
}

drained || setup_fail 'В очереди моста ещё есть работа. Дождись, пока /status покажет, что задач нет, и запусти откат снова.'
service_bound || setup_fail 'Служба krotov-telegram.service не привязана к этой копии. Останови мост вручную и проверь настройку.'

restart_service() {
  printf '%s\n' 'Откат не выполнен. Запускаю службу на прежней версии.' >&2
  systemctl --user start "$unit" || true
}

restore_previous() {
  printf '%s\n' 'Откат не выполнен. Возвращаю версию, с которой он начинался, и запускаю службу.' >&2
  # Only once plugin/.env was replaced: a backup copy that failed half way must never overwrite the intact file.
  (( ${env_replaced:-0} )) && cp -p -- "$env_backup" "$env_file" || true
  git switch --quiet "$previous" 2>/dev/null || git switch --quiet --detach "$old" || true
  (cd "$setup_repo/plugin" && setup_install_deps) || true
  systemctl --user start "$unit" || true
}

echo 'Останавливаю службу: новые сообщения Telegram и вебхука подождут до запуска.'
systemctl --user stop "$unit"
# From here any exit before success (set -e included) starts the service again; after the switch it also
# switches the copy back.
trap restart_service EXIT
drained || setup_fail 'Пока служба останавливалась, в очереди появилась работа. Повтори откат позже.'

guest_bytes=0
[[ ! -f $guests ]] || guest_bytes=$(stat -c '%s' -- "$guests")
backup=$state_dir.before-rollback-$(date -u +%Y%m%dT%H%M%SZ).tar.gz
echo "Сохраняю архив состояния: $backup"
tar -czf "$backup" -C "$(dirname -- "$state_dir")" "$(basename -- "$state_dir")" ||
  setup_fail 'Не удалось сохранить архив состояния.'

echo "Переключаю копию на $branch."
trap restore_previous EXIT
# The old build's /update and automatic update (self-update.ts) fetch KROT_UPDATE_BRANCH from origin even on a
# branch without an upstream, so with it set they would fast-forward the rollback branch back to the new code.
# For the rolled-back copy both are switched off in plugin/.env (values are never printed); the previous file is
# kept beside it and put back if the rollback fails.
env_backup=${backup%.tar.gz}.env
cp -p -- "$env_file" "$env_backup" || setup_fail 'Не удалось сохранить копию plugin/.env.'
env_next=${backup%.tar.gz}.env-next
awk '/^[[:space:]]*(export[[:space:]]+)?KROT_(UPDATE_BRANCH|AUTO_UPDATE)=/ { print "# rollback.sh: " $0; next } { print }
  END { print "KROT_AUTO_UPDATE=0" }' "$env_backup" > "$env_next" || setup_fail 'Не удалось подготовить plugin/.env.'
chmod 600 -- "$env_next"
mv -f -- "$env_next" "$env_file"
env_replaced=1
echo 'Самообновление старой версии выключено: в plugin/.env KROT_AUTO_UPDATE=0, KROT_UPDATE_BRANCH закомментирован.'
echo "Прежний plugin/.env сохранён: $env_backup"
if git rev-parse --verify --quiet "refs/heads/$branch" >/dev/null; then git switch --quiet "$branch"
else git switch --quiet -c "$branch" "$target"; fi
# update.sh reads it to name the way forward from the rollback branch.
git config "branch.$branch.krotovPrevious" "$previous"
(cd "$setup_repo/plugin" && setup_install_deps) || setup_fail 'Не удалось установить зависимости старой версии.'
if [[ -f $guests ]] && (( $(stat -c '%s' -- "$guests") < guest_bytes )); then
  setup_fail 'Журнал гостевых потоков изменился; архив состояния сохранён.'
fi
if ! systemctl --user start "$unit" || ! systemctl --user is-active --quiet "$unit"; then
  setup_fail 'Старая версия не запустилась; архив состояния сохранён.'
fi
trap - EXIT
printf '%s\n' "Откат выполнен: копия на ${target:0:12}, ветка $branch. Архив состояния: $backup" \
  "Вернуться вперёд: git switch $previous, верни plugin/.env из $env_backup и перезапусти службу." \
  'Убери из AGENTS.md абзац о том, что мост сам начинает ход, когда субагент завершил работу: старая версия так не делает.'
