## Summary
Verdict: BLOCK

I reviewed bd5e684..1bbba38 (Tyrande v0.3.2: restart-loop protection, /restart, /update, /update codex) against `docs/design/self-update-spec.md`. The full suite passes (463 pass, 0 fail). Most of it is sound: it cannot loop forever, a crash or hang on the first start of an update is rolled back, and nothing is restarted after exit 78. Two cases still leave the bot dead or stuck without an automatic recovery:
- the first start of a new version (the "trial boot") exits 78;
- the boot guard's rollback is cut off partway.

One commit also claims the bot token is kept out of /update's commands, and that is not true.

## Findings / Changes

Risky areas, reviewed first: a live service restarting and updating itself (data and availability), secrets passed to child processes, concurrency between /update and owner turns, and messages to the owner (Telegram sends from the bridge and from `notify-failed.sh`). The diff does not touch money or auth.

### 1. Delivered (brief questions)
- **Can it loop forever: no (met).** Exit 78 is never restarted (`examples/krotov-telegram.service:23`). The start limit of 6 starts in 300 s ends a crash loop and the failure notice goes out once. Safe mode starts after 3 unhealthy boots (`boot-ledger.ts` `safeMode`) and stays up without the startup watchdog. Planned restarts with no new owner message stop at 2 within 300 s (`restart-intent.ts:15,63`). The startup watchdog's cycle of about 190 s still falls inside the 300 s chain gap, so safe mode catches it.
- **Can a failed update leave the bot dead with no rollback: partly met.**
  - Covered: a crash, a hang (startup watchdog, then exit 75, then the guard) and an interrupted `apply` (phase=applying, then the guard rolls back).
  - Not covered: exit 78 on the trial boot (F1) and an interrupted guard rollback (F2).
- **Race between /update and owner turns: partly met.** `busy()` is checked only once, before a fetch, install and tsc that take minutes. The restart then runs with no second check (F4).
- **Dirty tree: met.** Checked in `check()` and again in `apply()` (`self-update.ts:137-141,212-215`), and `reset --keep` is used everywhere.
- **Secrets in commands and logs: partly met.** The environment filter is real, but bun loads `plugin/.env` by itself (F3). The token also stays out of curl's arguments in `notify-failed.sh:46-47`.
- **Trial misjudged by an operator restart: not met.** A `systemctl restart`, a reboot or a 409 conflict during the first ~2 minutes of the trial rolls back a good update (F5). Chat `/restart` is blocked during the trial (`update-commands.ts:55`).
- **npm or bun install interrupted:**
  - bridge install inside `apply`: covered;
  - the guard's own install: not covered (F2);
  - `/update codex`: nothing is recorded on disk, so a bridge killed during `npm install -g` leaves Codex half-installed with no rollback (F6).

### 2. Design (against the spec)
- **S9, in-process updater instead of `systemd-run`:** a deliberate deviation, explained at `self-update.ts:1-13`. The reasoning holds because every step finishes before exit 75.
- **S9 step 5, rollback after 1 failed trial boot instead of 2:** the guard rolls back when `boots>=1` (`boot-guard.sh:58-62`). The spec asked for 2 attempts ("one failure can be the network"). This is the cause of F5.
- **S9 lock:** an in-memory flag, not a kernel lock. That is enough for a single process, but a manual `./update.sh` run at the same time is not excluded.
- **S11 doctor, partly delivered:**
  - in: pending update and unit drift;
  - missing from /doctor: ledger summary, last exit reason, safe-mode flag, `fatal.json`.
  - Heartbeat age belongs to S8, which is out of this brief.

### 3. Code

**F1 (Blocking) — exit 78 on the trial boot: no rollback, bot stays down. Location: `plugin/src/codex/server.ts:2543-2544`.**
- How it happens: an update tightens `RuntimeEnvSchema` or adds a new fatal-config message. The trial boot throws, and `exitCodeFor` returns 78.
- Consequence:
  - `RestartPreventExitStatus=78` stops systemd from starting the unit again, so `boot-guard.sh` never runs and the rollback never happens.
  - `notify-failed.sh:11` stays silent on 78.
  - The owner gets "ошибка настройки… исправь настройку", which does not mention the update. A beginner will go looking for a config error. Recovery happens only if the owner runs `systemctl restart`, and then only by accident: the guard sees boots=1.
- Verified by reading: the guard is only `ExecStartPre`, and nothing in `main().catch` reads the pending record.
- Minimal fix: in the catch, when `<git-dir>/krotov-update-pending` is phase=trial with to==HEAD, exit 1 instead of 78, so systemd restarts and the guard rolls back. Add a test.
- Brief gap: the executor's brief should have said that every exit path of the trial boot, 78 included, has to reach the boot guard.

**F2 (Blocking) — an interrupted guard rollback leaves the record stuck and the dependencies half-installed. Location: `plugin/scripts/boot-guard.sh:56-57` and `plugin/src/codex/self-update.ts:165`.**
- How it happens: `roll_back` runs `reset --keep` and then `bun install`. If the install is cut off (`TimeoutStartSec=300` on a slow network, a reboot, OOM), HEAD is already `from` but the record still says phase=trial.
- On the next start the guard logs "HEAD moved since the update, record left as is" and never runs the install again.
- Consequence:
  - `node_modules` may be left half old, half new;
  - the owner is never told about the rollback;
  - `check()` sees phase=trial with HEAD==from and refuses /update forever ("Предыдущее обновление ещё проверяется");
  - /doctor says "мост сам вернёт прежнюю", which is not true here.
- Verified: reproduced with `sim/interrupt.ts`, which kills the first guard run during install (output in Evidence).
- Minimal fix: in the guard's trial branch, treat `head == from` as an unfinished rollback (run install again, then write rolled_back or rollback_failed). In `check()`, do not refuse when phase=trial and HEAD==from.
- Brief gap: the executor's brief should have asked for the guard to be safe to re-run after being killed at any step.

**F3 (Non-blocking) — bun loads `plugin/.env`, so the token reaches install and tsc anyway. Location: `plugin/src/codex/self-update.ts:203-204` (and the tsc call at `:224`, the guard at `boot-guard.sh:42`).**
- `runCommand` filters `process.env` before calling `bun install` and tsc, but bun loads `.env` from its working directory, and that directory is `plugin/`.
- Verified in a scratch dir: the root postinstall script printed `postinstall sees: present`. `--no-env-file` and `--env-file=/dev/null` did not stop it on bun 1.3.9; only `--ignore-scripts` did.
- So the claim in commit 8aa4779 ("keep the bot token out of the commands /update runs") does not hold.
- The extra risk is small: dependency code already runs inside the bridge with the token.
- Minimal fix: `bun install --frozen-lockfile --ignore-scripts`, which matches the brief's own test command. Otherwise, correct the comment.
- Related: `codexEnvironment` passes `GBRAIN_BEARER`, one of the declared secrets, to the same children (`environment.ts:3`).

**F4 (Non-blocking) — /update and /update codex restart in the middle of an owner turn. Location: `plugin/src/codex/update-commands.ts:113-121,163-172`.**
- How it happens: the command runs in the background (`server.ts` handleCommand), and `busy()` is checked before the fetch, install and tsc steps. If the owner sends a task during those minutes, `plannedRestart` exits 75 straight away. The agent-marker path waits for idle; this one does not.
- Consequence: the running turn is cut off and comes back through inbox recovery, where its side effects are uncertain.
- Verified by reading.
- Minimal fix: before `restart`, check `busy()` again. If busy, wait for idle the way `BridgeRestart` does, or refuse new turns while `running` is set.

**F5 (Non-blocking) — a single failed trial boot triggers rollback. Location: `plugin/scripts/boot-guard.sh:58-62`.**
- A trial boot that ends for any reason before the health mark is treated as a failure: an operator `systemctl restart`, a reboot, a 409 conflict ("A bot already owns" → 75), or a Telegram outage that trips the 180 s watchdog. All of these roll back a good update.
- The spec (S9.5) asks for 2 attempts.
- Minimal fix: roll back at `boots>=2`, or when the previous exit was 1 or a watchdog exit and not 0.

**F6 (Non-blocking) — /update codex keeps no record on disk. Location: `plugin/src/codex/codex-update.ts:181-196`.**
- If the bridge is killed during `npm install -g`, Codex is left half-installed. Nothing records the previous version, and safe mode has no command to put Codex back.
- The owner only gets the safe-mode notice; the manual `npm install -g @openai/codex@<old>` hint is sent only when `apply` finishes on its own.
- Minimal fix: write the previous version to the state dir before installing, and show it in safe mode and /doctor.

**F7 (Non-blocking) — S11 is only partly done. Location: `plugin/src/codex/doctor-command.ts:286-287`.** /doctor has no ledger chain, last exit, safe-mode flag or `fatal.json`.

### Blocking
- `plugin/src/codex/server.ts:2543` — exit 78 on an /update trial boot stops systemd from restarting, so the boot guard never rolls back. Map 78 to 1 while a trial for HEAD is pending.
- `plugin/scripts/boot-guard.sh:56` — a rollback cut off after `reset --keep` leaves phase=trial: the install is never re-run, the owner is never told, and `self-update.ts:165` refuses /update forever. Treat HEAD==from as an unfinished rollback.

### Non-blocking
- `plugin/src/codex/self-update.ts:204` — bun loads `plugin/.env`, so install and tsc still see TELEGRAM_BOT_TOKEN. Add `--ignore-scripts` or correct the claim; `GBRAIN_BEARER` is also allowlisted (`environment.ts:3`).
- `plugin/src/codex/update-commands.ts:121` (and `:172`) — the restart after apply does not check `busy()` again and cuts off an owner turn that started during the update.
- `plugin/scripts/boot-guard.sh:58` — rolls back after 1 failed trial boot instead of the spec's 2, so an operator restart, reboot, 409 or network blip rolls back a good update.
- `plugin/src/codex/codex-update.ts:181` — no on-disk record of the previous Codex version, so an interrupted `npm install -g` has no recovery path.
- `plugin/src/codex/doctor-command.ts:286` — S11 is missing the ledger summary, last exit, safe-mode flag and `fatal.json`.

## Evidence
- `cd plugin && bun install --frozen-lockfile --ignore-scripts` → 108 packages; `bun test --cwd .` → `463 pass, 0 fail, 2324 expect() calls, 62 files`.
- `.env` autoload, tested in a scratch dir `sim/envtest`:
  - `bun install` → `postinstall sees: present`;
  - same with `--no-env-file` and with `--env-file=/dev/null` → still `present`;
  - `--ignore-scripts` → no script ran;
  - `bun r.js` → `runtime sees: present`.
- `bun sim/interrupt.ts` runs the real `plugin/scripts/boot-guard.sh` in a temp git repo with a fake bun that hangs and is SIGKILLed after 2 s:
  - after the killed start: `HEAD==from true | record: phase=trial`;
  - second start stderr: `boot-guard: HEAD moved since the update, record left as is`;
  - `install re-run on second start: false | record: phase=trial`.
- Read: the spec (all 177 lines); the full diff of the units, `install.sh`, `boot-guard.sh`, `notify-failed.sh`, `exit-codes.ts`, `unit-contract.ts`, `self-update.ts`, `restart-intent.ts`, `update-commands.ts`, `codex-update.ts`, the `server.ts` wiring, `watchdogs.ts`, `boot-ledger.ts` and `doctor-command.ts`.
- There is no `sources/` folder and no gate-results file. Tests were run here at base 1bbba38, which is the reviewed head.

## Not done / uncertain
- F1 was checked by reading the code and the documented systemd behaviour (`RestartPreventExitStatus`). I did not run it under a real systemd user unit.
- I am not sure whether systemd ignores a start timeout of an `ExecStartPre=-` command. Either way F2 reproduces with any kill: a reboot, OOM or SIGKILL.
- I did not run any test against a real Telegram, Codex or npm registry.
- I only skimmed `safe-mode.ts` and the tests; I did not audit them line by line.
- The bash guard and the TS record parser accept the same fields, but I did not test them against each other.
- F4: I did not trace how inbox recovery handles a turn that was cut off.
- Brief gaps are noted on F1 and F2. The other findings were discoverable from the spec the brief named.

## Forks
- Graded F1 and F2 as Blocking / rejected Non-blocking / both directly answer the brief's "dead with no rollback" and "install interrupted" questions, and each fix is a few lines.
- Graded F3 as Non-blocking / rejected Blocking / dependency code already runs inside the bridge with the token, so the new exposure is mostly a false claim in a comment.
- Reproduced in scratch scripts in the job dir / rejected editing repo tests / the review is read-only and the guard refuses writes to the worktree.
- Used no subagents / rejected a parallel review / the diff fit in direct reading within the budget.

## Progress
- 11:00 UTC listed the diff, read the units, install.sh and the shell scripts
- 11:01 UTC ran the full test suite: 463 pass, 0 fail
- --:-- read self-update, restart-intent, update-commands, codex-update and the server wiring
- --:-- read the spec sections S1–S11
- --:-- confirmed bun loads .env for install scripts (sim/envtest)
- --:-- reproduced the stuck record after an interrupted guard rollback (sim/interrupt.ts)
- --:-- read boot-ledger and doctor-command (S11)
- 11:05 UTC wrote the report
