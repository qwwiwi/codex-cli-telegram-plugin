## Summary

Verdict: BLOCK  
Risk areas covered were owner authorization, concurrent turns, checkout and dependency integrity, credential handling, systemd recovery, and Telegram sends.  
Reviewed `bd5e684..1bbba38` against `docs/design/self-update-spec.md`. Reproduced a restart loop that bypasses the start limit and command races that can interrupt an update or an owner turn.

## Findings / Changes

### Delivered

| Requirement | Result |
|---|---|
| Exit codes and systemd limits | Partly met. Fresh units implement 0/1/75/78 and cap fast crash loops. Existing units retain their previous settings. `plugin/src/codex/exit-codes.ts:24`, `install.sh:260` |
| Boot ledger, health mark, backoff, safe mode | Partly met. All are wired in. Safe mode can exit on a persistent polling conflict, and a clean stop followed by a gap over five minutes clears it. `plugin/src/codex/server.ts:214`, `plugin/src/codex/boot-ledger.ts:51` |
| `/restart` and `/update` | Partly met. Owner commands are wired, but restart admission and rollback have gaps. `plugin/src/codex/update-commands.ts:51`, `plugin/src/codex/self-update.ts:265` |
| `/update codex` | Partly met. A returned install, version, or handshake failure triggers recovery while the updater is alive. Process interruption has no recovery record. `plugin/src/codex/codex-update.ts:162` |
| Doctor | Partly met. Unit drift and pending updates are reported. The ledger, last exit, safe-mode flag, and heartbeat age are absent. `plugin/scripts/doctor.ts:143`, `plugin/src/codex/doctor-command.ts:286` |

### Design

- S9 uses an in-process update and a guard inside the updated checkout. The spec calls for an independent updater, kernel lock, and two trial attempts. The implementation rolls back on the second start regardless of how the first ended. `docs/design/self-update-spec.md:159`, `plugin/scripts/boot-guard.sh:54`
- S8’s heartbeat and systemd watchdog and S10’s approval-layer self-kill guard are absent. A trial that blocks the JavaScript event loop can stay active without reaching rollback. `docs/design/self-update-spec.md:152`, `docs/design/self-update-spec.md:168`, `examples/krotov-telegram.service:8`

### Code

- **High — Unbounded restarts.** Stub eight `getUpdates` calls to return 409 after 10 seconds each. The actual poller exhausts them in 108 seconds with backoff. Safe mode uses the same poller and exits 75. Starts 118 seconds apart never exceed three per 300 seconds. Keep safe mode alive on conflict or persist a retry budget across windows. Verified with the poller and a 50-boot clock model. `plugin/src/codex/server.ts:280`, `plugin/src/telegram/poller.ts:669`
- **High — Trial can stop without rollback.** A target that rejects existing configuration exits 78, so systemd never runs the guard again. A target that deletes the guard also defeats recovery because `ExecStartPre` points into the checkout and ignores its absence. Install the guard outside the checkout and trigger rollback independently of trial restart policy. Verified with the exit classifier and unit inspection. `plugin/src/codex/server.ts:2543`, `examples/krotov-telegram.service:13`
- **High — Operator restart is misjudged.** Start a trial, then restart the unit before the health mark. The guard rolls back even after a clean stop. The suggested `/update rollback` also refuses the live trial because it consults only the last successful update. Record the trial’s exit outcome and allow explicit rollback from the pending record. Reproduced with Bash and TypeScript stubs. `plugin/scripts/boot-guard.sh:54`, `plugin/src/codex/self-update.ts:270`
- **High — Updates and turns overlap.** Pause `/update` during its check, then start an owner turn. The update still applies and restarts. `/update unknown` clears the running flag, a `/restart` already waiting for its acknowledgement can race an update, and a failed post-apply Telegram send prevents the restart entirely. Use one maintenance reservation across turn and restart admission, and make the committed restart independent of Telegram delivery. Reproduced all four orderings. `plugin/src/codex/update-commands.ts:51`, `plugin/src/codex/server.ts:2132`
- **High — Interrupted npm install can strand Codex.** Stop the bridge after npm starts replacing the active prefix. The previous version lives only in memory, so the next start has no recovery action if the binary was left missing or unusable. Stage into a separate prefix and switch after the handshake. Verified by tracing install and startup. `plugin/src/codex/codex-update.ts:162`
- **High — Ignored files can be overwritten.** An ignored local `plugin/.env` passes the dirty check. If a target starts tracking that path, the fast-forward uses Git’s default overwrite behavior. Add `--no-overwrite-ignore` and test with a harmless ignored fixture. Confirmed the ignore rule and merge invocation. `plugin/src/codex/self-update.ts:143`, `plugin/src/codex/self-update.ts:221`
- **High — Update subprocesses inherit an unrelated credential.** A placeholder test confirmed that `runCommand` strips the bot-token variable and forwards `GBRAIN_BEARER`. The new Bun install paths also omit the existing installer’s `--ignore-scripts`. Use an update-specific environment and retain the installer’s script policy. `plugin/src/codex/self-update.ts:27`, `plugin/scripts/boot-guard.sh:42`
- **High — Existing units retain the old restart policy.** Upgrade through `update.sh`, then rerun `install.sh --start` with the old generated unit. The updater leaves the unit in place and the installer refuses the changed unit. Migrate the known old generated unit while preserving custom units. Verified by shell inspection. `update.sh:98`, `install.sh:260`

### Blocking

plugin/src/codex/server.ts:280 — Bound repeated polling failures in safe mode.  
examples/krotov-telegram.service:13 — Keep rollback available after exit 78 and changes to the guard.  
plugin/scripts/boot-guard.sh:54 — Distinguish operator stops from failed trials and make explicit trial rollback work.  
plugin/src/codex/update-commands.ts:51 — Serialize maintenance with owner turns and restarts.  
plugin/src/codex/codex-update.ts:162 — Preserve a usable Codex installation across interruption.  
plugin/src/codex/self-update.ts:221 — Protect ignored local files during fast-forward.  
plugin/src/codex/self-update.ts:27 — Remove unrelated credentials from update children and restore install-script restrictions.  
install.sh:260 — Migrate existing generated units to the restart contract.

### Non-blocking

plugin/src/codex/boot-ledger.ts:191 — Persist safe mode across a clean stop longer than five minutes.  
plugin/src/codex/exit-codes.ts:30 — Invalid `KROT_FORMAT_REMINDER` exits 1 and retries. Map it to 78. Verified with the classifier.  
plugin/src/codex/doctor-command.ts:286 — Complete S11 and retain rollback-failure diagnostics after the boot notice.  
plugin/package.json:10 — The job supplied no gate-results artifact for this code change.

## Evidence

- `git rev-parse HEAD` returned `1bbba38fd1a5ffa2757e8abfe92106b67ff254fd`. The worktree was clean and `git diff --check bd5e684..1bbba38` passed.
- `bash -n` passed for `install.sh`, `boot-guard.sh`, and `notify-failed.sh`. A guard harness with stubbed Git and Bun confirmed that a second trial start resets the checkout and a failed reinstall enters terminal `rollback_failed`.
- Read-only Node harnesses exercised the command handler, rollback selection, exit classifier, poller timing, ledger chain, and subprocess environment. The environment check reported only variable presence.
- The design document’s implementation directions were used as review criteria. No UI files changed.

## Not done / uncertain

The Bun suite and type check were unavailable because Bun and `plugin/node_modules` were absent. Live systemd, Telegram, and npm interruption tests were excluded by the sandbox. Bun’s dotenv loading during install was unverified. No code or commits changed.

## Forks

none

## Progress

- 10:58 UTC Verified HEAD and read the design and changed paths.
- 10:59 UTC Traced service startup, safe mode, and both update paths.
- 11:00 UTC Reproduced the command races and trial rollback refusal.
- 11:01 UTC Verified the poller timing and exit classification offline.
- 11:02 UTC Verified guard and credential handling and checked the final worktree.
