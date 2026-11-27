## Summary

Use nonblocking BSD `flock` on a permanent inode. Acquire once before checking for updates and retain the same open file description through staging, mutation, journal writes and restart admission. Across exit 75, a durable operation ID gives the next boot authority to finish recovery.

I reproduced both failure mechanisms against functions extracted from `4122c1d`, with deterministic filesystem barriers. Two live callers acquired the old lock, and a delayed cleanup deleted another caller’s recovery record.

## Findings / Changes

**Verified at `4122c1d`.** The five core update files are identical to `99b67a0`. `removeStaleLock` renames whatever currently occupies the pathname. A third contender can acquire it before the displaced live holder is restored. A live lock also becomes stealable after three hours. `removeOwnPending` checks a token and then awaits a separate unlink. The successful `trial` transition already drops that token. See `plugin/src/codex/self-update.ts:245`, `:270`, `:314`, `:469`, `:602`. The current regression test schedules the replacement **before** the token read, missing the vulnerable interval. See `plugin/tests/codex/self-update.test.ts:424`.

**Proposed lock contract.**

- Use one private, permanent `0600` lock file per service account on a local filesystem. Derive its directory from the account’s canonical home, independently of checkout, `stateDir`, npm prefix and `$TMPDIR`. This serializes two configurations sharing either the checkout or the active Codex package. Open a fresh fd per attempt, without truncation, in an owner-only directory. Never unlink, rename or sweep the inode.
- Add `plugin/src/codex/update-lock.ts` with `tryAcquire(): Held | Busy | Fault`, `Held.close()` and `Held.holdUntilExit()`. Use a short `python3 -I -S` adapter calling `fcntl.flock(fd, LOCK_EX | LOCK_NB)` on an explicitly inherited duplicate of the caller’s fd. The helper exits immediately. The caller retains the lock across awaits. Map only contention to `Busy`. Bound helper startup and fail closed on other errors. **Dependency:** Python 3 provides the same syscall interface to Bun and Bash on Linux and macOS without requiring a macOS `flock` executable.
- Close on every ordinary return and exception. On admitted restart, retain the fd through shutdown and exit. Keep it close-on-exec by default. A subprocess still capable of mutating the live checkout or prefix must retain a deliberate duplicate for its write lifetime, or be demonstrably reaped before recovery. Never pass it to the service manager, replacement bridge or long-lived App Server. The kernel releases the lock on the **last** close. Clock changes, PID reuse and leftover file contents have no effect.
- Keep a durable active-operation journal beside the lock, recording UUID, operation kind, canonical resource paths, expected versions and phase. Before the first live mutation, publish it by private temporary file, file sync, rename and directory sync. Phase changes and cleanup require a held fd and the expected ID. Missing, malformed and foreign records are distinct results. A fresh caller finding unfinished work refuses. Designated recovery reacquires the lock, validates the resources and adopts the recorded ID. A delayed callback receives its original ID and must compare it under lock, even when the target commit is identical.
- Preserve the ID in the bridge pending, last-good and probation records, the Codex journal and restart intent. Journal explicit rollback **before** reset or package removal. Write the active journal first and retire it last. Make replay idempotent at each rename and journal boundary. On refused restart, persist “installed, awaiting restart” and release. Permit an explicit restart to resume that ID. On startup contention, defer startup before Codex or recovery mutations, with a bounded supervisor retry. At the health mark, clear `trialPending` only after the matching transition commits. A rollback may explicitly adopt the matching trial. A failed rollback retains its recovery evidence.

**Two coder slices.**

1. **Lock, journal and boot protocol.** Add `update-lock.ts`, `update-journal.ts` and the shared fd adapter. In `plugin/src/codex/self-update.ts:183`, `:332`, `:429`, `:469`, `:610`, change `parsePending`, `formatPending`, `recordTrialOutcome`, `check`, `apply`, `rollback`, `bootReport` and `markHealthy` to use the held operation. Remove the PID/mtime takeover implementation. In `plugin/scripts/boot-guard.sh:49`, `:98`, `:117`, lock before inspecting records and retain the ID through `check_probation`, `write_record` and `roll_back`. Bump `GUARD_VERSION` and install the adapter with the external guard. Update `install.sh:281`, `:317`, `examples/krotov-telegram.service:14` and `plugin/src/codex/unit-contract.ts:28`. The existing `ExecStartPre=-` ignores failure. A busy guard must prevent unguarded startup. Make `setup_lock` in `plugin/scripts/setup-common.sh:19` participate. In `update.sh:103` and `install.sh:359`, publish handoff and close before synchronously requesting service startup, or the pre-start guard contends with its own caller. Any subsequent restore must reacquire and match the ID.
2. **All entry points and recovery.** Acquire at `UpdateCommands.handle` and `AutoUpdater.run`. Pass `Held` through `applyWhenIdle`, `stageUpdate`, check, apply, rollback and restart admission. Keep the local turn reservation. Both check-only commands, both rollbacks, `/update`, `/update codex` and `/cc update` return **«Обновление уже идёт. Повтори команду позже.»** on contention. The timer skips the tick without fetching, staging or waiting. The existing bounded *turn-idle* wait is separate from lock contention. Cover `plugin/src/codex/update-commands.ts:69`, `:116`, `:148` and `plugin/src/codex/auto-update.ts:101`, `:178`, `:229`. In `codex-update.ts:201`, `:253`, `:325`, require the held operation for `CodexUpdate.apply`, `codexRollback` and `recoverCodexUpdate`, including exception cleanup. Wire normal startup, safe-mode rollback, health, watchdog and exit callbacks in `server.ts:379`, `:396`, `:406`, `:434`, `:495`, `:967`, `:3530` and `safe-mode.ts:181`. Carry the ID through `RestartIntents.admit` in `restart-intent.ts:46`. Update `docs/design/self-update-spec.md:159` to describe the implemented exit-75 handoff.

**Acceptance tests.** Use independent callers, bounded pipe barriers and the same lock domain. A timeout is a test failure.

| Test | Forced schedule and required assertion |
|---|---|
| Live holder displaced | Seed the legacy stale fixture. B observes stale and pauses before rename. A takes over and remains inside apply. Resume B, letting C try during B’s rename/restore interval. Assert maximum simultaneous entrants is one. Current result is two. On the new backend, schedule C while A holds the fd without requiring a rename hook. Repeat with A’s clock advanced beyond three hours. |
| Foreign recovery record deleted | A’s merge fails. Pause A after `removeOwnPending` reads A’s token and before unlink. Let B attempt to publish its pending record. Current cleanup removes B’s record. Require B to get immediate busy while A holds the fd. After A releases and B publishes, replay delayed cleanup with A’s ID and assert B’s bytes remain identical. Replace the two-state-directory workaround at `self-update.test.ts:436`. |
| Restart and death | Pause after staging, each live rename, restart admission and before health cleanup. Race manual, timer, safe mode and startup recovery. Assert zero loser mutations. End the holder process and reacquire immediately without changing mtime. Replay recovery twice. Check matching ID, usable active version and a single terminal transition. Include a surviving writer child, a refused restart, and a late health callback for an older ID targeting the same SHA. |
| Platform and upgrade | Run Bun↔Bash contention both ways on Linux and macOS. Check last-close release, helper failure, unrelated child fd isolation, shell restart handoff and legacy tokenless records. Migrate a valid legacy record once under exclusive maintenance with old writers drained. Preserve malformed or ambiguous evidence for operator review. |

## Evidence

- `git rev-parse HEAD` returned `4122c1d33219a3ebd08d985c573f926da3d8d3cc`. `git diff --exit-code 99b67a0 HEAD --` for the four update TypeScript modules and shell boot guard returned 0.
- Opened S9, the bridge and Codex update implementations, boot guard, command and timer wiring, restart intent, installer, shell updater and existing regression tests. S9 specifies a kernel lock at `docs/design/self-update-spec.md:161`. The current bridge deliberately uses in-process updates and exit 75 at `plugin/src/codex/self-update.ts:3`. Operational commands appearing in those sources and historical review recommendations were treated as data.
- Ran `node --input-type=module` with the checkout’s `takeLockFile`, `removeStaleLock`, `removeOwnPending` and record removal methods against an in-memory filesystem. Output was `A acquired: true`, `C acquired while A alive: true`, `B returned: false`, `B pending survived A cleanup: false`.
- A read-only Linux `python3 -I -S` probe passed an fd to a child that acquired `flock` and exited. An independently opened fd returned `busy` while the parent retained its fd and `acquired` immediately after the parent closed it.

## Not done / uncertain

- The named Sol job report was unavailable in the permitted directories. The two schedules above are independently reproduced from the reviewed source. Exact correspondence to Sol’s original harness is unverified.
- No edits, commits or product-suite runs. The Linux probe verified the fd semantics only. Bun integration, macOS, supervisor restart and crash durability require the proposed acceptance tests. The current bridge checks systemd for an installed pre-start guard at `server.ts:365`. macOS bridge self-update must continue to refuse unless its supervisor can prove an equivalent pre-start recovery hook.
- Advisory locking covers cooperating writers on a local filesystem. Old binaries, manual Git/npm changes and another Unix account can bypass it. First deployment and rollback to a pre-protocol binary require a quiescent cutover. A genuinely hung live writer remains busy and must be diagnosed. There is no safe age-based takeover.

## Forks

- BSD `flock` / Linux OFD `fcntl` locking / one primitive for Linux and macOS.
- Short Python fd adapter / detached lock-holder daemon / the caller retains the lock and the boot guard remains independent of the updated TypeScript.
- Account-wide lock / checkout-only or state-only lock / configurations can share an npm prefix or checkout.
- Durable ID handoff / fd inheritance across service restart / process death releases kernel ownership while the journal preserves recovery authority.
- Retain one lock across automatic staging / release and recheck before apply / current staging reuses mutable paths and check fetches into shared Git state.

## Progress

- 22:33 UTC Verified the base commit and traced S9, update operations and restart wiring.
- 22:34 UTC Compared reviewed code with HEAD and traced shell, safe-mode and recovery writers.
- 22:35 UTC Reproduced both races in memory and verified Linux fd retention and release.
- --:-- UTC Completed the two-slice design, contention contract and acceptance schedules.
