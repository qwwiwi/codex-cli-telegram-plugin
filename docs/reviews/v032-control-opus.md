## Summary
Verdict: SHIP WITH FIXES

This was a control review of only the fix delta d6c50c8..ec5cafb (Tyrande v0.3.2: self-update, restart-loop guard, safe mode). I checked the 8 High findings in `v032-r3-sol.md` and F1–F7 in `v032-r3-opus.md`.
- **Findings:** every cited finding is `closed`. I found no new issue that loses data, bricks the bot or leaks secrets.
- **Tests at ec5cafb:** 489/489 pass and tsc exits 0.
- **Mutation check:** 4 guard families, 8 mutations. The four the brief named all turn a test red. Three extra mutations, one per family, survive: the `server.ts` wiring of the exit-78 fix, the turn gate in `startNext`, and the `update.sh` merge flag. Those three are Non-blocking test gaps; by reading, the code itself is correct.

## Findings / Changes

**Risky areas, reviewed first:**
- the guard and rollback of a live service: `boot-guard.sh`, the unit file, `install.sh` unit migration;
- secrets in child processes;
- concurrency between /restart, /update and owner turns;
- Codex binary replacement, where data or availability could be lost;
- owner Telegram sends.

Money and auth are not touched.

### 1. Delivered: each cited finding

| Finding | Status | Where / how verified |
|---|---|---|
| sol H1 / safe mode exits 75 on a persistent 409, which loops forever | closed | `safe-mode.ts:57-71` `pollThroughConflicts` backs off in-process (30 s doubling, at most 10 min); wired at `server.ts:358-368`. Covered by safe-mode tests "outlasts a persistent 409" and "ends on other error". |
| sol H2 + opus F1 / a trial that exits 78 is never rolled back; the guard lives inside the checkout | closed | `exit-codes.ts:67-69` and `server.ts:2601-2604` turn 78 into 1 on a trial, and the record gets outcome=crash. The guard copy now lives in the state dir: `install.sh:233-241`, `krotov-telegram.service:14`. It is refreshed only after the health mark (`self-update.ts:347-352`). `guardInstalled` requires that copy (`server.ts:233-237`). Mutation m1a is red. |
| sol H3 + opus F5 / an operator restart rolls back a good trial; `/update rollback` refuses a live trial | closed | `boot-guard.sh:75-92`: outcome=stop tries again, crash or watchdog rolls back, a killed or planned exit rolls back only on the 2nd failure (S9.5). `self-update.ts:362-377` rolls back from the pending record. Covered by tests. Mutation m1c is red. |
| sol H4 + opus F4 / updates and turns overlap; `/update <unknown>` clears the flag; a `/restart` waiting for its send races an update; a failed send stops the restart | closed | One reservation is taken synchronously before the first await (`update-commands.ts:85`). An unknown subcommand returns before it (`:68-74`). `notify()` swallows send errors (`:107-109`). The restart waits for `turnActive` (`:113-116`). `startNext` and the agent restart honour `maintenanceActive` (`server.ts:557,2186`). Mutation m2a is red. |
| sol H5 + opus F6 / an interrupted `npm install -g` strands Codex | closed | `codex-update.ts:180-219`: stage prefix, then version + handshake on the staged binary, then two renames. Every phase is recorded in `<state>/codex-update.json`. `recoverCodexUpdate` runs at startup (`server.ts:291`). Mutation m3a is red. |
| sol H6 / an ignored file is overwritten by the fast-forward | closed | `--no-overwrite-ignore` at `self-update.ts:304` and `update.sh:88`. Mutation m4a is red; m4b survives (see Non-blocking). |
| sol H7 + opus F3 / update children inherit credentials; no `--ignore-scripts` | closed | `updateEnvironment` has no GBRAIN_BEARER and no tokens (`environment.ts:7`). `INSTALL_ARGS` adds `--ignore-scripts` (`self-update.ts:50`), and tsc runs with `--no-env-file` (`:52`). The guard installs with `--ignore-scripts` (`boot-guard.sh:53`). Covered by tests. |
| sol H8 / existing units keep the old restart policy | closed | `install.sh:244-306` replaces only byte-exact earlier generated units, keeps a `.bak`, and leaves custom units alone. I compared the pre-v0.3.2 template with `git show a525206:install.sh` lines 233-237: identical. The setup test covers the v0.3.2 in-checkout variant. |
| opus F2 / an interrupted guard rollback leaves phase=trial forever | closed | `boot-guard.sh:67-69` finishes the rollback when HEAD==from. `self-update.ts:245-249` refuses only a live trial of HEAD. Covered by tests. |
| opus F7 / S11 doctor gaps | closed for the Codex part only | `doctor-command.ts:197-206,304-310` adds the Codex record. The ledger and safe-mode lines are still out of this delta; the brief cites F7 only as non-blocking. |
| sol NB / `KROT_FORMAT_REMINDER` exits 1 | closed | `exit-codes.ts:14` |

### 2. Design
- **Matches the design R3 asked for:** S9.5 (two attempts, a verdict from how the boot ended), the guard outside the checkout, a staged Codex switch, and one maintenance reservation.
- **Still deviates, as before:** the in-process updater instead of an independent one. Both earlier reviews accepted that.

### 3. Code
- No new Blocking issue.
- A trial whose shutdown hangs and is ended by the shutdown watchdog (`server.ts:461`, `process.exit`) records no outcome. The guard counts it as one failure, so a 2nd one rolls back. This is the intended S9.5 fallback, not a defect.

**Mutation survivors.** Each was verified by mutating the scratch copy and running the full suite; each stays at 489 pass / 0 fail.
- `server.ts:2604`: replacing `exitCodeDuringTrial(classified, trial !== undefined)` with `classified` brings back the R3 exit-78 brick, and no test sees it. Only the helper is tested.
- `server.ts:2186`: removing `maintenanceActive()` from `startNext` lets an owner turn start during /update, and no test sees it. The `UpdateCommands` test only checks `maintenance()`.
- `update.sh:88`: removing `--no-overwrite-ignore` is not seen by any test.

**Gate artifact.** The job dir has no `sources/` and no gate-results file. I ran the gate myself at HEAD ec5cafb instead: bun test 489/489, tsc exit 0.

### Blocking
none

### Non-blocking
- `plugin/src/codex/server.ts:2604` — no test covers the 78→1 wiring on a trial; a regression would bring back the R3 brick. Minimal fix: move the catch-path decision into a tested function, or add a startup test with a trial record and a fatal config error. brief gap: the brief should have asked for a test of the wiring, not only of the helper.
- `plugin/src/codex/server.ts:2186` — no test covers the `startNext` maintenance gate. Minimal fix: an integration test where a message arrives during a paused /update check and no turn starts.
- `update.sh:88` — no test covers `--no-overwrite-ignore` in the shell updater. Minimal fix: in the setup test, add a target that tracks an ignored fixture and assert the merge refuses.

## Evidence
- `git rev-parse HEAD` returned `ec5cafbe737bd74573cb2f36570a7bfd76f2d4d3`; the worktree is clean.
- Scratch copy: `tmp/base` in the job dir (cp of the tree without `.git`), then `bun install --frozen-lockfile --ignore-scripts`.
  - The first run gave 487/489. Both failures were copy artifacts: `ROADMAP.md` and the release notes were missing. After copying them: `489 pass, 0 fail, 2431 expect() calls, 62 files`.
  - `node_modules/.bin/tsc --noEmit -p .` exited 0.
- Mutations: `mut/sub.py` applies and reverts each one; logs are in `mut/*.log`.

  | Mutation | Result |
  |---|---|
  | m1a: exit-codes helper `return code` | red (1): "exit 78 on the trial boot … becomes 1" |
  | m1b: server.ts catch uses `classified` | **survives** (489/0) |
  | m1c: guard no longer rolls back on crash/watchdog | red (2) |
  | m2a: `/restart` takes no reservation | red (1): "an /update waiting for the /restart acknowledgement cannot start" |
  | m2b: `startNext` ignores maintenance | **survives** |
  | m3a: renames moved before the staged probe | red (2): "failed handshake of the staged Codex leaves the active one untouched" |
  | m4a: self-update merge without `--no-overwrite-ignore` | red (3) |
  | m4b: update.sh merge without the flag | **survives** |

  - After the reverts, `diff -r -q -x node_modules tmp/base/plugin work/plugin` shows only a `__pycache__` folder, and `update.sh` is identical: the scratch copy is clean.
- `bash -n` passed for `boot-guard.sh`, `install.sh` and `update.sh`.
- Read: both R3 reports and the full delta diff of all 14 source and script files. I compared the old unit template against `git show a525206:install.sh`.

## Not done / uncertain
- I did not run anything under real systemd, npm or Telegram. The exit 78→1 restart and the guard copy under `ExecStartPre` were checked by reading and with the unit tests.
- I assumed that `npm install -g` keeps the Codex platform binary nested inside `lib/node_modules/@openai/codex`, so the rename moves the whole package. I did not check this against a real npm install.
- I did not check that `paths.root` (`getStatePaths`) and the `TELEGRAM_STATE_DIR` string `install.sh` reads are byte-identical when the state path contains a symlink. If they differ, `guardInstalled` refuses /update; the bot does not break.
- The legacy-unit match depends on the current bun and codex paths. A unit generated when those paths were different is treated as custom and kept, so /update is refused with a hint. I did not test this.
- The guard copy is refreshed only by a healthy /update or an `install.sh` rerun, not by `update.sh`. Today that does no harm; a future change to the record format could make it matter. I did not test it.
- No subagents were used.

## Forks
- Added one extra mutation per family (the `server.ts` wiring, the `startNext` gate, `update.sh`) / rejected running only the 4 named mutations / the named ones hit tested helpers, and the extras show whether the guards are tested where they are wired.
- Graded the 3 survivors Non-blocking / rejected Blocking / the code is correct by reading; the gap is in regression protection only.
- Ran mutations in a cp copy inside the job dir / rejected a git worktree / review jobs are read-only, and the guard refuses `git archive` and similar commands.

## Progress
- 11:50 UTC read both R3 reports and the delta stat
- --:-- built the scratch copy, ran the baseline suite and tsc (489/489, exit 0)
- --:-- read the diffs of the guard, install/update, unit, exit codes, environment, self-update, safe-mode, update-commands, server and codex-update
- --:-- ran 8 mutations with revert; 3 survivors
- --:-- checked the turn entry points, state-dir agreement and the legacy unit template against an old install.sh
- 11:59 UTC confirmed HEAD and shell syntax, updated PROGRESS.md, wrote the report
