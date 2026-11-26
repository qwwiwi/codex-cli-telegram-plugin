## Findings / Changes

No product code changed, nothing committed. Paths below are relative to the Hermes clone unless prefixed `work/`.

### 1. Hermes mechanisms (verified in code)

**A. Exit codes** – `gateway/restart.py:13,17`
- `75` (EX_TEMPFAIL) = "restart me"; `78` (EX_CONFIG) = "fatal config, do not restart".
- 75 is set only when a restart was requested via the service: `gateway/run_shutdown.py:2041-2044`.
- 78 is raised at `gateway/run_bootstrap.py:623,659,723`, `gateway/run_startup.py:1375-1381` and `hermes_cli/gateway.py:4187`.
- Transient refusals deliberately use 75, not 78, so the unit is retried rather than parked: `hermes_cli/gateway.py:4190-4205`.

**B. systemd unit** – `hermes_cli/gateway.py:3160-3190`
```
StartLimitIntervalSec=0
Restart=always  RestartSec=5
RestartForceExitStatus=75  SuccessExitStatus=75  RestartPreventExitStatus=78
KillMode=mixed  ExecReload=/bin/kill -USR1 $MAINPID
ExecStopPost=-<gateway.cgroup_cleanup>  TimeoutStopSec=<computed, floor 60>
```
- `Type=simple` by default; `Type=notify` + `NotifyAccess=main` + `WatchdogSec` only when `systemd_watchdog_seconds > 0` (`gateway.py:3144-3147`, default 0 at `gateway/config.py:651`).
- The unit is rewritten on every boot: `gateway.py:4486-4492`.
- **Gap:** with the start limiter off, any crash that is not 78 respawns every 5 s forever. The comment at `gateway.py:4175-4186` says 78 is the only backstop.

**C. sd_notify** – `gateway/systemd_notify.py:16-28`
- Hand-rolled: `AF_UNIX`/`SOCK_DGRAM`, non-blocking, `@` mapped to the abstract namespace.
- `READY=1` is sent only once the gateway is running (`run_shutdown.py:1611-1623`); `WATCHDOG=1` every interval/2; `STOPPING=1` before the drain.
- **Gap:** one tick later than 25% of the interval sets `_unhealthy` and feeding stops for good (`systemd_notify.py:91-94`), so a single GC or CPU stall gets the process killed.

**D. Respawn-storm backoff** – `gateway/status.py:205-237`, `hermes_cli/gateway.py:4412-4455`
- Ledger `<home>/gateway-starts.log`, one epoch per line. More than 5 starts in 120 s triggers `sleep(min(300, 5·2^min(n−5,6)))` before start.
- **Gaps:** it only slows the loop and only logs a warning; it runs at `gateway.py:4519`, after imports and guards, so an import-time crash never reaches it.

**E. Restart-loop breaker** – `gateway/restart_loop_guard.py`
- State `<home>/gateway/restart_loop.json` = `{"boots":[ts…]}`, capped at 50.
- Boots chain while the gap is ≤ `max(window 60, max_gap 300)` s (`:68-89`); it trips at 3 chained boots (`:30,117`).
- The only caller is `gateway/run_restored_delivery.py:30-35`: a tripped breaker **skips auto-resume only**; the gateway still boots and serves inbound.
- Only boots that have resume candidates are recorded. All I/O fails open.
- A twin chain in `lifecycle_notice_loop.json` mutes the shutdown notice after 3 delivered (`:157-180`).
- Separately, a session active across 3 restarts is auto-suspended: `gateway/run.py:3670-3671`, `run_shutdown.py:2028-2030`.

**F. Watchdogs**
- *Startup* – `hermes_startup_watchdog.py:43-84`: thread armed before imports, 300 s (floor 30), up to 3 CPU-progress extensions, phase leases up to 900 s, stack dump, `os._exit(75)`. Disarmed at `gateway/run_startup.py:923-924`.
- *Loop liveness* – `gateway/shutdown_watchdog.py:103-158`: OS thread probes the loop every 30 s with a 10 s timeout; 3 strikes → forensics capped at 5 s → `os._exit(75)`.
- *Shutdown* – `shutdown_watchdog.py:448-495`, armed at `run_shutdown.py:2104-2108`: leash = drain + 60 s, then dump, release PID file and lock, `os._exit(1)`. It stays armed if teardown raises (`:498-525`).
- *Heartbeat* – `<home>/state/gateway.heartbeat` with `{pid, updated_at, monotonic, start_time, mem, oom}`, every 30 s (`shutdown_watchdog.py:38,330-353`). It is written off-loop, so a PID-suffixed tick socket is the real loop witness (`:308-318`).

**G. `/restart` path** – `gateway/slash_commands.py:545-609`
1. Redelivery check.
2. Write `.restart_notify.json` and `.restart_last_processed.json` (`{platform, requested_at, transport_profile, update_id}`).
3. Send the ack before teardown: `gateway/restart_ack.py:14-32`.
4. `via_service = supervisor or container`, then `request_restart(detached=not via_service, …)` (`:606-608`).
- Under systemd this is exit 75. The comment at `:603-605` states that detached setsid fails there because `KillMode=mixed` kills the cgroup.
- The `setsid bash -lc` helper is used only when unsupervised: `gateway/run_shutdown.py:1448-1472`, with a bounded wait and a log in `gateway/restart_watcher_env.py:51-68`.
- Restart waits for idle; the timeout only warns: `gateway/restart_when_idle.py:101-137`. A failed restart resets state and keeps serving: `:153-189`.
- Redelivery guard: `gateway/run_busy.py:1514-1571`. Telegram only; `update_id <= recorded` is stale. If the marker is missing, it suppresses once within 60 s of a boot that came from `/restart`.

**H. `/update` path and the cgroup question**
- The spawn is `setsid bash -c "hermes update --gateway > out; rc → .update_exit_code"` (`slash_commands.py:129-160`). That alone does not leave the cgroup.
- The real escape is `hermes_cli/update_cmd_posix_pause.py:273-305`:
```python
cmd = ["busctl", bus, "call", "org.freedesktop.systemd1", ..., "StartTransientUnit", "ssa(sv)a(sa(sv))",
       f"hermes-update-{os.getpid()}.scope", "fail", "2", "PIDs", "au", str(len(pids)), *map(str, pids), ...]
```
- It moves the updater and its in-unit ancestors into their own scope, then polls `/proc/self/cgroup` for 5 s for proof.
- If it cannot prove it is out, the unit is not stopped ("keeps running until after the update", `:316-320`).
- The final fleet restart may still kill the updater, so the exit code is written first: `hermes_cli/update_finish.py:55-58`, `update_completion.py:442-446`.
- The gateway watcher follows `.update_pending.json` / `.update_exit_code` for 1800 s: `gateway/run_notifications_update.py:35-37,144-159`.

**I. `hermes update` core** – `hermes_cli/update_cmd.py`
- Start: sweep dead git locks (`:1800-1805`), backup snapshot (`:1818`), arm the pause and adopt paused sets orphaned by a killed update (`update_cmd_posix_pause.py:78-101`).
- Pause record: written before the first stop, owner = pid + start time, kernel-locked, removed only after a verified resume; the next launch resumes it if the owner is dead (`update_pause_record.py:1-36`).
- Commit point: marker `.git/hermes-update-pull` is durable before git writes anything, so a later launch restores a torn tree (`update_cmd_commit.py:1-14`).
- Post-pull checks: `py_compile` of the critical files into a temp dir (`:209-215,331-351`) plus a subprocess import of 4 modules (`update_cmd_validation.py:10-45`).
- Rollback: `_roll_back_broken_update` at `:898-972` runs `reset -q <pre>`, then `reset --hard <pre>`, drops added files, verifies the tree; on failure it prints the manual recipe and owes the restore to the next launch.
- Mutual exclusion: marker `.hermes-update-in-progress` plus a kernel lock in the git dir (`update_lock.py:1-20`).
- If the in-process restart fails, a fresh-process recovery runs under `systemd-run --user --scope` and fails closed when that is unavailable (`update_abort_recovery.py:101-116`).

**J. Self-kill guard** – `tools/terminal_tool_guards.py:561-652`
- Active only in a supervised gateway. It scans the command and any scripts it references (`cron/lifecycle_guard.py:1538`) for systemctl/launchctl/`hermes gateway restart|stop|uninstall` and host-interpreter kills.
- It cannot be forced, and an unscannable script is refused with an explicit reason.

**Hermes gaps (inferred, update tree only partly read):**
- No safe mode.
- No rollback when a new version passes the checks but crashes at boot.
- No owner notification of a loop.
- If the scope escape fails, nothing survives to roll back after the last restart.

### 2. Map to our bridge

| Mechanism | Ours | Where |
|---|---|---|
| Exit 75 planned restart | exists | `work/plugin/src/codex/server.ts:336-340` |
| Exit 78 fatal config | **missing**: every config error exits 1 and restarts every 10 s forever | `server.ts:2282-2287` |
| Unit | different: `Restart=on-failure`, `RestartSec=10s`, no Force/Prevent status, no watchdog | `work/install.sh:229-233` |
| Start limit | example sets `StartLimitIntervalSec=0`; installed unit keeps the systemd default, which 10 s spacing never reaches (inferred from systemd defaults) | `work/examples/krotov-telegram.service:3` |
| Boot counter / backoff / safe mode | **missing** | – |
| Auto-resume breaker | **missing**: inbox and handoff are always recovered | `server.ts:1885,2269` |
| Restart when idle + ack first | exists | `work/plugin/src/codex/restart-bridge.ts:83-102`, `server.ts:331-335` |
| Redelivery guard | exists, different: we own the persisted offset, `inbox.finish(id)` runs before the request, and the handoff rejects an older or equal `ownerMessageId` | `server.ts:1878-1879`, `work/plugin/src/codex/restart-handoff.ts:35-45` |
| Shutdown watchdog | **missing**: `finally` awaits `task`, `flushing`, `work.close()` with no bound, so a hang on the exit-75 path leaves the bridge alive and deaf | `server.ts:2272-2279` |
| Startup / loop watchdog, heartbeat | **missing**: the existing timer watches Codex turns, not the bridge | `server.ts:766-789` |
| Pre-update checks | exists and stronger: tests, build and doctor in a staged directory | `work/update.sh:69-80` |
| Rollback | partial: only on deps failure or `is-active` false right after restart; a crash 15 s later is missed | `update.sh:89-108` |
| Cgroup escape for a chat update | **missing**: from inside the bridge, `systemctl --user restart` kills `update.sh` before its rollback branch | `update.sh:103` |
| Killed-midway record | **missing** | – |
| Self-kill guard | prompt text only | `restart-bridge.ts:34-40`, `work/plugin/src/codex/doctor-command.ts:305-309` |

### 3. Implementation spec (each item: test first)

**S1. Exit-code contract** – new `plugin/src/codex/exit-codes.ts`
- 0 = operator stop, 75 = planned restart, 78 = fatal config, 1 = crash.
- `main().catch` maps the known config-error list at `server.ts:2284` to 78; a token-lock conflict and 409 exhaustion map to 75.
- Before a 78, write `state/fatal.json` `{v:1, at, reason}` and try one owner message.
- Test: `exit-codes.test.ts` – each known error maps to 78/75/1; a bad token never produces a restartable code.

**S2. Unit** – `install.sh` and the example
- `Restart=on-failure`, `RestartSec=10s`, `RestartForceExitStatus=75`, `SuccessExitStatus=75`, `RestartPreventExitStatus=78`, `TimeoutStopSec=90`.
- `StartLimitIntervalSec=300`, `StartLimitBurst=6`, `OnFailure=krotov-telegram-failed.service`.
- The OnFailure unit is a oneshot shell script outside the bun code path that sends one Telegram message using the token from `plugin/.env`.
- Why 6 in 300 s: at 10 s spacing a hard crash trips in about a minute, and 6 is more than safe mode (3) plus rollback (2), so those act first. This deliberately departs from Hermes's `StartLimitIntervalSec=0`.
- Tests: an install test asserts the generated unit text; a doctor check reports drift in an existing unit.

**S3. Boot ledger and health mark** – new `plugin/src/codex/boot-ledger.ts`
- State `state/boot-ledger.json`: `{v:1, boots:[{at, commit, invocation, planned, healthyAt?, exit?}], clearedAt?}`, capped at 50, atomic write, fails open on I/O errors.
- Healthy = first successful `getUpdates` and Codex handshake, then 120 s of uptime.
- Chain = trailing boots without `healthyAt` with gaps ≤ 300 s (the Hermes rule; it catches both 10 s loops and watchdog-kill cycles of about 150 s).
- Tests: chain maths with injected `now`; gap > 300 breaks the chain; a healthy boot clears it; a corrupt file is treated as empty; a backwards clock does not break the chain.

**S4. Backoff** – same module
- More than 5 boots in 120 s → sleep `min(300, 5·2^(n−5))` before connecting.
- Test: table of n → delay.

**S5. Safe mode** – `server.ts` wiring plus new `safe-mode.ts`
- When the chain reaches 3, start the poller and owner commands only (`/doctor`, `/status`, `/restart`, `/update rollback`).
- Do not start Codex, recover the inbox, run the handoff verification or resume goals. Inbound owner messages are stored, not run.
- One owner notice per chain, recorded in the ledger. The process stays up.
- Leaving is owner-only: `/restart` sets `clearedAt` and marks the next boot as a trial; one unhealthy trial boot returns straight to safe mode.
- Tests: a 3-boot chain → Codex factory not called and one notice sent; a 4th boot sends no second notice; a failed trial boot re-enters safe mode.

**S6. Planned-restart intent and agent-loop breaker**
- State `state/restart-intent.json`: `{v:1, kind:'restart'|'update', at, invocation, ownerMessageId, fromCommit, toCommit?}`, written before exit 75.
- A restart is honoured only if `ownerMessageId` is greater than the last honoured one. This extends the existing handoff rule to the path without verification.
- Three planned restarts chained within 300 s with no new owner message → refuse and tell the owner.
- Tests: the same message id twice gives one restart; a third chained request is refused.

**S7. Shutdown and startup watchdogs**
- On `shutdown()`, arm an unref'ed 45 s timer that calls `process.exit(process.exitCode ?? 1)`. 45 s stays under `TimeoutStopSec=90`.
- Startup: not ready within 180 s → exit 75 (this counts in the chain).
- Tests: fake timers with a never-resolving `work.close()` → exit is called with 75 preserved; ready in time → timer cleared.

**S8. Heartbeat and sd_notify**
- `state/bridge-heartbeat.json` `{pid, at, invocation, commit}` every 30 s from the event loop. In single-threaded JS this is a true loop witness. Doctor reports its age.
- `WATCHDOG=1` through `bun:ffi` `sendto`, behind `KROT_SD_WATCHDOG=1`. install.sh sets the flag and `WatchdogSec=180` / `NotifyAccess=main` only after a self-test passes.
- Keep `Type=simple`, so a failed `READY` can never block a start.
- Tolerate two missed ticks rather than Hermes's one.
- Tests: heartbeat cadence with fake timers; the notifier is a no-op without `NOTIFY_SOCKET`; a self-test script against a local datagram socket.

**S9. Self-update with auto-rollback** – `update.sh` plus new `plugin/scripts/boot-guard.sh`
1. A chat-initiated update runs as `systemd-run --user --collect --unit krotov-update-<ts> ./update.sh --restart`, its own cgroup. If there is no user bus, refuse and print the manual steps (fail closed, as Hermes does).
2. A kernel lock, plus `state/update-pending.json` `{v:1, id, from, to, pid, pidStart, startedAt, phase}` written before the merge. Phases: `staged → applied → restarting → verifying → done | rolled_back`.
3. After the restart, wait up to 180 s for `state/boot-ok.json` `{commit, invocation, at}` with `commit == to`, written by the bridge at the S3 health mark. This replaces the bare `is-active` check.
4. Otherwise `git reset --keep from`, reinstall deps, restart, wait for boot-ok on `from`, set `phase=rolled_back`.
5. If the updater is killed midway: `ExecStartPre=-boot-guard.sh` (bash, no bun) counts boots of `to` while the update is pending. At 2 attempts with no boot-ok and the updater pid dead, it performs step 4 itself. Why 2: one failure can be the network.
6. The bridge on the old version reads `rolled_back` and tells the owner once which commit failed and which was restored.
- Tests (bash, temp git repos, stubbed `systemctl`): the happy path ends at `done`; no boot-ok → rolled back and old HEAD restored; a killed updater plus 2 guard runs → rollback; a dirty tree → refused untouched; a second concurrent update → refused by the lock.

**S10. Self-kill guard** – approvals layer
- Flag commands that target `krotov-telegram.service` (systemctl stop/restart/kill), kill the bridge PID or its bun image by name, or run `update.sh --restart` directly. Refuse with the sanctioned route (the restart marker or `/update`).
- Test: a table of commands → blocked or allowed; a script that cannot be read is blocked with a reason.

**S11. Doctor**
- Add: ledger summary, last exit reason, safe-mode flag, pending update, heartbeat age, unit drift.
- Test: extend `doctor-command.test.ts`.

**Order:** S1+S2, then S3–S5, S7–S8, S9, S6+S10, S11.

