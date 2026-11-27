## Summary
Verdict: BLOCK
Design verdict in the brief's terms: **ACCEPT WITH CHANGES**. Astra's core idea (a kernel `flock` on a permanent inode, taken on an inherited descriptor, with boot-guard participating) is right and closes both schedules. Three parts must change before coding: the lock must be keyed on the checkout rather than the account, the Python adapter should be `flock(1)`, and the operation-ID journal plus the ~15-file entry-point sweep should be cut. The smallest design is one slice of 4 files, given below.
I could not read Astra's full report (the job guard blocks other jobs' folders), so I judged the brief's summary against the code at 4122c1d. I confirmed the replacement mechanism with a live experiment on this host.

## Findings / Changes

**Risky areas:** concurrency (lock takeover), data deletion (the recovery record `krotov-update-pending`), and the boot guard (it runs `git reset --keep` on the checkout). No money, auth or external sends.

### 1. Delivered: does Astra's design answer the three questions?

1. **Closes both interleavings: met, with one condition.**
   - A never-unlinked inode with a non-blocking kernel lock has no takeover path and no clock, so the rename race (`plugin/src/codex/self-update.ts:270-286`) and the 3h steal (`:132`, `:251`) cannot occur.
   - The delayed-cleanup deletion (`:469-471`, a read-then-`rm` gap) needs two updaters inside at once, so it closes with them.
   - Condition: the brief says "per-account inode". If that means the state directory, it repeats a hole that exists today (see Blocking).
2. **Python dependency: not met; use `flock(1)`.**
   - `python3` is not an installer prerequisite; `flock` is (`plugin/scripts/setup-common.sh:13`, `README.md:77`), and the installer is Linux-only (`setup-common.sh:9`), so the macOS `mkdir` variant is moot.
   - `flock -n 0` on a descriptor passed as the child's stdin does exactly what the Python adapter would: the lock sits on the bridge's own open file and survives the helper's exit.
   - Bun FFI: rejected. It was not tested here; from memory (not checked against Bun docs) `bun:ffi` is experimental, the libc name differs between glibc and musl, and errno is not readable.
   - In-process only, relying on `bot.lock`: rejected. It leans on another pidfile heuristic (`plugin/src/telegram/poller.ts:139-225`) and does not cover two bridges on one checkout.
3. **Scope proportional: not met.**
   - Every bridge entry point for the bridge's own update already goes through `SelfUpdate.lock()` at three call sites (`self-update.ts:501`, `:571`, `:645`), so swapping the lock internals gives all of them the busy refusal.
   - `/update codex` and its rollback guard a different resource (the npm prefix) with their own flag (`plugin/src/codex/codex-update.ts:154`) and are outside both schedules.
   - Holding the lock across the staged check would refuse `/update check` and `/update rollback` for minutes and buys nothing: `apply()` re-checks HEAD and cleanliness under the lock (`self-update.ts:574-577`).
   - The journal across exit 75 duplicates the pending record, and the bash guard would have to parse a second source of truth on the recovery path.

### 2. Design: the smallest design (final)

1. Lock inode: `<git-dir>/krotov-update.lock`, opened with `'a'`, mode 0600; never unlinked or renamed; content unused.
2. It is keyed on the checkout because HEAD, `node_modules` and `krotov-update-pending` are per checkout.
3. Bridge acquire, in `SelfUpdate.lock()`: keep the `this.locked` fast path, then `fd = openSync(path, 'a')`.
4. Then `spawnSync('flock', ['-n', '0'], { stdio: [fd, 'ignore', 'ignore'], timeout: 5000 })`.
5. Status 0 means held. Anything else (1, spawn error, timeout) means `closeSync(fd)` and the existing «Обновление уже идёт» refusal.
6. Release is `closeSync(fd)`. Process death of any kind releases through the kernel.
7. No pid, mtime, grace, stale check or takeover remains.
8. Delete `LOCK_FILE`, `lockStaleMs`, `lockGraceMs` (`self-update.ts:124-134`).
9. Delete `LockHolder`, `heldLockTokens`, `parseLockHolder`, `staleLockText`, `removeStaleLock`, `takeLockFile`, `releaseLockFile` (`:219-318`).
10. Lock path comes from `statePath()` only; drop the `stateDir` branch at `:433`.
11. Hold scope is unchanged: `check()`, `apply()` and `rollback()` each hold for their own duration.
12. The re-check in `apply()` under the lock (`:574-577`) is the single admission point for a stale plan.
13. No hold across the staged check and none across the restart.
14. Across exit 75 the pending record (`phase=trial`) stays the only durable state; no journal.
15. `token` and `removeOwnPending` stay as they are, now only defensive.
16. `boot-guard.sh`, after resolving its paths: `exec 9>>"$lock"` then `flock -n 9`, held until the guard exits.
17. If the lock is busy: log "update lock held, recovery left for the next start" and `exit 0`, touching nothing.
18. If `flock` is missing in the guard: log and recover unlocked. A bridge without `flock` can never be an updater, so recovery wins.
19. Bump the guard version to 3 in `boot-guard.sh:2` and `GUARD_VERSION` at `self-update.ts:71`; `ensureGuardCopy` already installs the new guard before any apply.
20. Untouched: `codex-update.ts`, `update-commands.ts`, `auto-update.ts`, `server.ts`, safe mode, `update.sh`, `install.sh`, `setup-common.sh`.
21. No new dependency.

**Exact files (one slice):**
- `plugin/src/codex/self-update.ts`
- `plugin/scripts/boot-guard.sh`
- `plugin/tests/codex/self-update.test.ts`
- `plugin/tests/codex/boot-guard.test.ts`
- plus one line in `CHANGELOG.md`

**Acceptance tests (A1–A3 must be red at 4122c1d first):**
- **A1, takeover race:** 8 processes start at once on a lock file pre-filled with junk and an old mtime. Each holder does `mkdir crit`, sleeps 50 ms, then `rmdir`. Expect zero `EEXIST` and at least one busy.
- **A2, live steal:** a holder process holds the lock, the file's mtime is set 4 h back, and a contender gets busy. After `SIGKILL` of the holder the contender acquires at once.
- **A3, record:** rewrite the test at `self-update.test.ts:436-470`. Two `SelfUpdate` objects with different `stateDir` on one repo; B's `apply` while A is paused at install returns `{ok: false, stage: 'state'}`, never runs `git merge`, and the pending record stays A's `phase=applying`, then becomes `trial`.
- **A4, guard refused:** with the lock held and a `phase=applying` record, the guard exits 0 with HEAD and record unchanged. After release, the next run ends in `rolled_back`.
- **A5, guard holds:** while the guard's stubbed `bun install` blocks, `check()` returns `busy`.
- **A6, no descriptor leak:** a holder with a live child is killed with `SIGKILL`; the lock is free.
- **A7, no `flock`:** with `flock` off PATH, `check()` is refused and the tree is unchanged; the guard still recovers.
- **A8:** the two tests at `self-update.test.ts:385` and `:409` are replaced, and `scripts/check.sh` is green on the head.

### 3. Code: current code at 4122c1d

**Verified**
- `self-update.ts:433` vs `:422`: the lock lives in the state directory but the records and HEAD are per checkout. Two bridges with different state directories on one checkout both enter. Verified by the repo's own test, which uses exactly this to get two applies in (`self-update.test.ts:436`, `:455-461`). Fix: design lines 1-2 and 10. Brief gap: Astra's brief should have said which resource the lock protects (the checkout, not the account).
- `update.sh:34` with `setup-common.sh:21-24`: `update.sh` and `install.sh` lock a different file (`krotov-setup.lock`), and `update.sh` never reads `krotov-update-pending`. A manual `update.sh` and a chat `/update` do not exclude each other. This is pre-existing and outside both schedules.

**Suspicions (not reproduced)**
- `self-update.ts:247-251`: lock age is wall-clock mtime, so a forward clock jump makes a fresh live lock look older than 3 h. The new design removes it.
- `self-update.ts:341`, `:615`, `:631`: `recordTrialOutcome`, `bootReport` and `markHealthy` rewrite or remove the record without the lock. They run in the one bridge process and `check()` refuses during a trial, so I left them alone.

**Gate evidence:** there is no `sources/` directory and no gate file. This is a design review with no diff, so that is not a finding.

### Blocking
- `plugin/src/codex/self-update.ts:433`: Astra's "per-account inode" must become a per-checkout inode in the git directory, or two bridges on one checkout still both enter.
- `plugin/scripts/setup-common.sh:13`: do not add `python3` as a runtime dependency of the update path; use `flock -n 0` on the inherited descriptor.
- `plugin/src/codex/self-update.ts:574`: cut the journal, the hold across the staged check, and the edits to codex update, safe mode and startup recovery (one slice of 4 files instead of two slices of ~15).

### Non-blocking
- `update.sh:103` and `install.sh:359`: as a follow-up, put `update.sh`/`install.sh` on the same inode. They must release descriptor 9 before `systemctl restart`, otherwise the guard finds the lock busy and skips recovery during their restart. This is why the minimal design uses a separate file.
- `update.sh:34`: `update.sh` should refuse while `krotov-update-pending` is `applying` or `trial`.
- `plugin/scripts/boot-guard.sh:1`: a guard that skips because the lock is busy leaves recovery to the next start. That is acceptable only because the only possible holder at that moment is a foreign bridge on the same checkout; say so in the header comment.
- `docs/design/self-update-spec.md:161`: the spec already asks for "a kernel lock"; note that `pid`/`pidStart` are not needed with it.

## Evidence
- Astra's report: `Read` and `Bash` on `/home/openclaw/.agent-jobs/thrall/jobs/261127-223328-0c0d/report.md` were both refused ("a job reads only its own folder and its work").
- Code read at 4122c1d:
  - `plugin/src/codex/self-update.ts:100-677`
  - `plugin/scripts/boot-guard.sh` (whole file)
  - `plugin/scripts/setup-common.sh:1-60`
  - `update.sh` (whole file)
  - `examples/krotov-telegram.service`
  - `plugin/tests/codex/self-update.test.ts:436-472`
  - grep over `install.sh`, `server.ts`, `update-commands.ts`, `auto-update.ts`, `codex-update.ts`
- Experiment in `<job>/tmp/lockexp/hold.ts`, with bun 1.3.9 and `flock` from util-linux 2.39.3, using the exact acquire from design lines 3-4:

| Case | Result |
|---|---|
| Holder process takes the lock | `first: held` |
| Second open in the same process | `busy` |
| Second bun process | `busy`, exit 1 |
| bash `exec 9<lock; flock -n 9` against the bun holder | exit 1 |
| After `kill -9` of the holder, its detached `sleep` child still alive | `held`, exit 0 (descriptor not inherited) |
| After `closeSync` in the holder | re-acquire `held` |
| bun against a bash-held lock | `busy`, exit 1 |

- The run ended with exit 144 because my final `pkill` matched its own shell; all lines above printed before that.

## Not done / uncertain
- Astra's full design was not read, so "per-account inode" and the journal details are judged from the brief's two sentences. If the inode is already in the git directory, the first Blocking line is void.
- The two reproduced schedules were not re-run. I traced them in the code: the rename race needs three processes (`self-update.ts:270-286`), the steal needs a lock older than 3 h (`:251`).
- No code or tests were written (read-only job). The acceptance tests are specified, not executed.
- The experiment ran on this host's local filesystem only. `flock` on NFS and behaviour on Bun versions other than 1.3.9 are untested; A6 guards the descriptor-inheritance assumption.
- Whether `scripts/check.sh` exists in this repo was not checked.
- The skip-when-busy rule in the guard is a judgement call: recovery is postponed rather than run under a foreign holder.

## Forks
- `flock(1)` on an inherited descriptor / Python `fcntl.flock` adapter / `flock` is already a checked prerequisite and the mechanism is identical, verified here.
- `flock(1)` / Bun FFI `dlopen` libc / avoids relying on FFI in the update path; the FFI drawbacks are from memory, not tested.
- Kernel lock in the git directory / in-process flag only, relying on `bot.lock` / about 20 lines buys coverage of two bridges on one checkout and drops a pidfile heuristic.
- Separate `krotov-update.lock` / reuse `krotov-setup.lock` / `update.sh` and `install.sh` hold their lock across `systemctl restart`, so the guard would skip recovery; unifying is a follow-up.
- Report `Verdict: BLOCK` with design verdict ACCEPT WITH CHANGES / SHIP WITH FIXES / the checklist ties BLOCK to a non-empty Blocking list, and the three changes must land before coding.

## Progress
- 22:36 UTC tried to read Astra's report; guard refused; continued from the brief
- 22:37 UTC read `self-update.ts` lock and record code, `boot-guard.sh`, entry-point modules
- 22:38 UTC read `setup-common.sh`, `update.sh`, the unit file, installer grep, server wiring
- 22:39 UTC ran the `flock(1)` inherited-descriptor experiment in the job tmp directory; all cases as expected
- 22:39 UTC checked existing lock tests and the two-state-directory test
- 22:40 UTC updated PROGRESS.md and wrote the report
