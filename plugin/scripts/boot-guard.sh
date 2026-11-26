#!/usr/bin/env bash
# Boot guard (docs/design/self-update-spec.md, S9): ExecStartPre=- of krotov-telegram.service.
# Runs in the unit's WorkingDirectory (the plugin directory) before every start, in bash only,
# so it works even when the new TypeScript cannot be loaded at all.
#
# It reads <git-dir>/krotov-update-pending, written by /update (plugin/src/codex/self-update.ts):
#   phase=trial, boots=0  -> this is the trial boot of the new commit: count it and start.
#   phase=trial, boots>=1 -> the trial boot did not reach the health mark: roll back.
#   phase=applying        -> the bridge died in the middle of /update: roll back.
# Rolling back = git reset --keep <from>, then bun install --frozen-lockfile. The result is
# phase=rolled_back (the old version tells the owner) or phase=rollback_failed.
# It never fails the start: every error is logged and the bridge starts anyway.
set -euo pipefail

log() { echo "boot-guard: $*" >&2; }

top=$(git rev-parse --show-toplevel 2>/dev/null) || { log 'not a git checkout, nothing to do'; exit 0; }
pending=$(git rev-parse --path-format=absolute --git-path krotov-update-pending 2>/dev/null) || exit 0
[[ -f $pending ]] || exit 0

v='' phase='' from='' to='' boots='' at=''
while IFS='=' read -r key value; do
  case $key in
    v) v=$value ;; phase) phase=$value ;; from) from=$value ;; to) to=$value ;; boots) boots=$value ;; at) at=$value ;;
  esac
done < "$pending"

sha='^[0-9a-f]{40}$'
if [[ $v != 1 || ! $from =~ $sha || ! $to =~ $sha || ! $boots =~ ^[0-9]+$ || ! $at =~ ^[0-9]+$ ]]; then
  log 'malformed update record, ignored'
  exit 0
fi

write_record() {
  local tmp="$pending.tmp"
  printf 'v=1\nphase=%s\nfrom=%s\nto=%s\nboots=%s\nat=%s\n' "$1" "$from" "$to" "$2" "$at" > "$tmp"
  mv -f -- "$tmp" "$pending"
}

roll_back() {
  log "rolling back from ${to:0:12} to ${from:0:12}"
  if git -C "$top" reset -q --keep "$from" && (cd "$top/plugin" && bun install --frozen-lockfile); then
    write_record rolled_back "$boots"
    log 'rolled back'
  else
    write_record rollback_failed "$boots"
    log 'rollback failed; check git status and dependencies'
  fi
}

case $phase in
  applying)
    roll_back ;;
  trial)
    head=$(git -C "$top" rev-parse HEAD)
    if [[ $head != "$to" ]]; then
      log 'HEAD moved since the update, record left as is'
    elif (( boots == 0 )); then
      write_record trial 1
      log "trial boot of ${to:0:12}"
    else
      roll_back
    fi ;;
  *) ;;
esac
exit 0
