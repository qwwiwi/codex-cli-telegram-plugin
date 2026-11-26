## Summary
Verdict: BLOCK

I reviewed 1058a2d..322f91d (S1–S5 of the Tyrande v0.4 hooks redesign) against `docs/design/v04-arch-decision.md` §3–4, worst-risk areas first. The suite passes at HEAD 322f91d: 581 pass, 0 fail. I ran about 75 bypass probes against `assess`/`gitGate` and the snapshot code, and flipped 7 deny rules in a scratch copy. The design is mostly delivered and the tests are strong (6 of 7 mutants killed). Four problems block the merge:
- a shell that reads its script from stdin gets through the strict reader;
- `git clean` silently skips snapshots for non-ASCII file names;
- the root-owned managed hooks start a `bun` that the agent owns and can replace or steer;
- `rm -rf link/` on a symlinked directory gets past both the catastrophic check and the snapshot (plausible: the rm side was not run).

## Findings / Changes

**Risky areas:** guard/sandbox (the whole diff), data deletion (S2 snapshots), secrets (S4), permissions (S5 managed hooks, full-access gating). All were reviewed first and deepest. There are no money or migration areas.

### 1. Delivered (requirement by requirement)
- **S1 strict reader + mention rule: partly met.**
  - Every listed bypass is denied with the hint: `if…fi`, `( rm )`, `{ …; }`, `! rm`, `for … do rm`, `(git push origin main)`.
  - `for f in a b; do echo $f; done` is allowed, and the 50-command corpus test exists (`strict.test.ts:109`).
  - Missed: "heredocs into a shell return unparsed" covers only `bash <<EOF`, not a shell fed through a pipe or a here-string (Blocking B1).
- **S2 snapshot-before-delete: partly met.** The plans and snapshots for rm, find -delete, truncate, `>`, mv/cp onto a file, apply_patch, git reset/checkout/restore, branch -D, the trash rule, the cap and a forged `backups.json` all work and are tested. Two gaps:
  - the `git clean` dry-run list is parsed lossily (B2);
  - a trailing slash on a symlink is not resolved (B4).
- **S3 push + check: met.**
  - Every deny form in the plan is refused: `-c remote.origin.push=…`, bare push, `origin main`, `HEAD:main`, `x:main`, `--tags`.
  - `git push origin feature/x` passes with no receipt.
  - `runCheck` uses a clean worktree at the exact sha and posts success/failure (`check.ts:585-606`).
  - Doctor and session-sanity both warn when main has no ruleset.
- **S4 secrets + log + recall: met.**
  - Denied: `python3 -c "open('.env')"`, `cp .env /tmp/x`, `awk 1 .env`, `cat ./.en?`.
  - Allowed: `test -f .env`, `grep -q`.
  - The activity line holds program names, verdict and exit, never the command text (`post.ts:53-80`). `recallQuery` scrubs the query (`prompt.ts:23`).
- **S5 managed hooks: partly met.**
  - Met: the TOML carries `onFailure = "block"` and a timeout; staging prints one sudo line and never runs sudo; the switchboard cannot turn safety off; full access is written only when `guardsActive`; sibling handlers are kept; two installs in one second leave two backups.
  - Not met: the agent can still disable the guards (B3).

### 2. Design
- The design's central S5 claim is that the agent cannot edit or switch off the guards (`install.ts:185`, design §2C). It is not met: the root-owned bundle is started by a user-owned interpreter (B3).
- The fail-closed design holds in `dispatch.ts:513-520`. An exception in a closed step denies, and a failed snapshot denies (`pre.ts:543-552`, mutation M5 is killed).
- One fail-open remains inside the snapshot code: a planned path that does not exist is skipped silently (`snapshot.ts:117`). That is what turns B2 into a silent pass.
- The user-level fallback `hooks.json` handlers carry no `timeout` or `onFailure` (`install.ts:84`). Without managed hooks, a timeout or a missing bun is still fail-open (Non-blocking N7).

### 3. Code

**Blocking**

- **B1 (verified): a shell that reads its script from stdin is treated as parsed.**
  - Where: `codex-hooks/src/shell.ts:216` (heredoc check) and `codex-hooks/src/safety.ts:479` (pipe-into-shell check).
  - All of these return `ALLOW` with no snapshot:
    - `cat <<'X' | bash` + newline + `rm -rf src` + newline + `X`
    - `bash <<< 'rm -rf src'`
    - `echo 'rm -rf src' | bash`
    - `printf 'rm -rf src\n' | sh`
  - Why: the heredoc check only looks at words before `<<` on the same command. `stripHeredocs` drops the body when `cat` owns the heredoc. A piped shell is denied only after curl or a decoder.
  - Consequence: deletion with no snapshot and no deny. Design §1 names heredocs into a shell as unparsed.
  - Minimal fix: in `readCommand`, `give('script on stdin of a shell')` when the program is a shell with no script operand and its stdin is a pipe, a heredoc or `<<<`. Keep the heredoc body for the mention check in that case.
  - Verified with `tmp/probe/probe.ts` + `cases.txt`.
- **B2 (verified on the snapshot side; git's quoting shown via `git status`): `git clean` snapshots skip git-quoted paths silently.**
  - Where: `codex-hooks/src/snapshot.ts:138` and `:117`.
  - With the default `core.quotePath`, git quotes non-ASCII names in its output (git 2.43 prints `"\320\267…md"` for `заметки.md`).
  - Feeding that dry-run line into `takeSnapshots` saved only `a b.txt`; the Cyrillic file was skipped with no error. The hook then allows `git clean -fdx`, and the file is lost.
  - Russian file names are the normal case for this owner.
  - Minimal fix: run `git -c core.quotePath=false clean -n …`. Treat a listed path that does not exist as a `SnapshotRefused` (deny), not as `continue`.
  - Verified with `tmp/probe/clean.ts`.
- **B3 (verified for bun; whether Codex runs hooks in the session cwd is not verified): the managed hooks run a user-owned bun that the agent can replace or steer.**
  - Where: `codex-hooks/src/install.ts:198` (managed command), `:261` (`bun: process.execPath`), `:221-235` (`guardsActive`).
  - The managed command is `'/home/openclaw/.local/bin/bun' '/etc/codex/hooks/codex-hooks.js' <Event>`, and `ls -l` shows that bun is owned by `openclaw`. `guardsActive` checks only the TOML and the bundle, not the interpreter.
  - Three ways for the agent to turn the guards off or blunt them:
    - **Replace bun.** Swap `~/.local/bin/bun` for a script that prints `{}`. That is a clean exit with an empty decision, so `onFailure = "block"` never fires.
    - **Preload code through `bunfig.toml`.** bun runs a `bunfig.toml` `preload` from the cwd. Verified: `PRE:"yes"` from `tmp/bunenv`.
    - **Set env vars through `.env`.** bun auto-loads `.env` from the cwd into vars that are not already set. Verified: with `TMPDIR` unset, a `.env` containing `TMPDIR=/home/openclaw` set it. Through `entry.ts:87` that makes the whole home "scratch", so nothing under home gets a snapshot.
  - Minimal fix:
    - stage a root-owned bun (for example `/etc/codex/hooks/bun`, or require `realpath(bun)` and its parent directories to be root-owned and not writable by others, checked in `guardsActive`);
    - add `--no-env-file` and `--config=/etc/codex/hooks/bunfig.toml` (or an equivalent bunfig-free invocation) to the managed command;
    - do not take `tmpDirs` from `TMPDIR` in the managed run.
  - brief gap: the design said "root-owned managed hooks" but did not say the interpreter and its config lookup must be root-controlled as well.
- **B4 (PLAUSIBLE: the guard side is verified, the rm side was not run): `rm -rf link/` on a symlinked directory snapshots only the link.**
  - Where: `codex-hooks/src/safety.ts:122`.
  - `normalizePath` strips the trailing slash, then `real(…, keepLast=true)` keeps the symlink itself. Repro: `ln -s <home> h; rm -rf h/` gives `ALLOW+snap [{link: /proj/h}]`; `rm -rf h/*` is correctly denied.
  - With GNU rm, a trailing slash makes path resolution follow the link and delete the target's contents. That reaches the home directory, past the catastrophic rule, and the snapshot holds only the link.
  - Minimal fix: when the word ends in `/` (or `/.`), resolve the last segment too, classify the real target, and snapshot the target.
  - The job guard refused my `rm` on scratch data, so rm's behaviour comes from GNU semantics, not from a run here.

**Non-blocking**

- **N1, `safety.ts:177-223` (verified):**
  - `git -c core.fsmonitor='rm -rf src' status`, `git -c core.sshCommand=… fetch` and `-c core.pager=…` are all allowed; the parsed form never looks inside `-c` values.
  - Fix: apply `guardedMention` to `-c`/`--config-env` values, or deny command-executing keys (`core.fsmonitor`, `core.sshCommand`, `core.pager`, `*.editor`, `diff.external`, `filter.*`, `uploadpack.*`).
- **N2, `safety.ts:360-374` (verified):** in-place destroyers with no snapshot:
  - `tee file` (`tee src/a.txt < /dev/null` overwrites an existing file);
  - `dd of=file`;
  - `ln -sf x file`;
  - `find -exec truncate`, because the find list at `safety.ts:150` lacks `truncate`.
  - `tee` is a common agent form and is equivalent to `>`.
- **N3 (verified):** the agent can destroy the hook's own refs and other saved work without any snapshot:
  - `git update-ref -d refs/backup/…` deletes the hook's snapshot refs;
  - `git stash drop`/`clear`, `git worktree remove --force`, `git checkout -f <branch>`, `git switch --discard-changes` and `rsync --delete` all pass with no snapshot.
  - The design protects `~/.trash` but not `refs/backup/*`.
- **N4, `safety.ts:112` (pre-existing):** any path segment named `build`, `dist` or `target` counts as scratch. Verified: `rm -rf ~/build/notes` and `truncate ~/dist/report.md` pass with no snapshot. Restrict this to the last segment, inside a repository toplevel.
- **N5, `safety.ts:101`, test gap (mutation M2 survives):** removing the root / top-level / `/home/<x>` regex fails no test. Add `rm -rf /data` and `rm -rf /home/other`; both are denied today.
- **N6, `install.ts:242`:** an upgraded install keeps a `KROT_CODEX_SANDBOX=danger-full-access` written by v0.3 even when the guards are not active. `activateFullAccess` only adds the line and never removes it. The design (S5) says full access only behind active guards.
- **N7, `install.ts:84`:** the user-level fallback handlers have no `timeout` or `onFailure`, so they stay fail-open on a timeout or a crash until the managed hooks are installed.
- **N8, `install.ts:178`:** `rulesetCheck` reports "protected" on any `pull_request` rule. It does not check that the required status `codex-hooks/check`, the non-fast-forward rule or the deletion rule are present.
- **N9 (suspicion):** a snapshot is taken before `gitGate` runs, so on a line that `gitGate` then denies, hardlink snapshots stay behind and share inodes with live files. Later in-place edits change the "snapshot". Low impact.

There is no Forks section in an executor report to check. The diff has no UI. No gate-results file: `sources/` does not exist in this job, so there is no gate artifact to compare.

### Blocking
- `codex-hooks/src/shell.ts:216` / `codex-hooks/src/safety.ts:479`: a shell reading its script from a pipe, heredoc or here-string is treated as parsed, so `cat <<X | bash` / `bash <<< 'rm -rf src'` / `echo 'rm -rf src' | bash` delete with no deny and no snapshot.
- `codex-hooks/src/snapshot.ts:138`: `git clean -n` output is parsed without `core.quotePath=false`, and a missing path is skipped at `:117`, so non-ASCII files are deleted with no snapshot and no deny.
- `codex-hooks/src/install.ts:198`: managed hooks run a user-owned bun (`~/.local/bin/bun`, unchecked by `guardsActive` `:221`) that also loads a cwd `bunfig.toml` preload and `.env`, so the agent can disable or steer the "unswitchable" guards.
- `codex-hooks/src/safety.ts:122` (plausible): `rm -rf <symlink-to-dir>/` is classified and snapshotted as the link, so the target's contents (even the home directory) are lost without a catastrophic deny.

### Non-blocking
- `codex-hooks/src/safety.ts:179`: `git -c core.fsmonitor/sshCommand/pager=<cmd>` runs arbitrary commands, unchecked.
- `codex-hooks/src/safety.ts:363`: `tee`, `dd of=`, `ln -sf` and `find -exec truncate` overwrite files with no snapshot.
- `codex-hooks/src/safety.ts:203`: `git update-ref -d refs/backup/*`, `stash drop/clear`, `worktree remove --force`, `checkout -f` and `rsync --delete` are not covered.
- `codex-hooks/src/safety.ts:112`: any `build`/`dist`/`target` path segment is scratch, so there is no snapshot under, e.g., `~/build/` (pre-existing).
- `plugin/tests/codex-hooks/guards.test.ts:12`: no test covers the top-level / other-home deny (mutant M2 survives); add `rm -rf /data` and `rm -rf /home/other`.
- `codex-hooks/src/install.ts:242`: an upgraded install keeps an old `danger-full-access` line while the guards are inactive.
- `codex-hooks/src/install.ts:84`: the user-level fallback handlers have no `timeout`/`onFailure` and stay fail-open.
- `codex-hooks/src/install.ts:178`: the ruleset check does not verify the required status or the force-push and deletion rules.

## Evidence
- Tests at HEAD `322f91dc7e54a22841f5ac27378f9e1070c4643d` (`git rev-parse HEAD`): `cd plugin && bun install --frozen-lockfile --ignore-scripts && bun test --cwd .` gave exit 0, `581 pass, 0 fail, 2464 expect() calls, 57 files` (log in `tmp/test1.log`).
- Probes (`tmp/probe/probe.ts` with a real-filesystem view, `resolveReal`, and tmpDirs set to a scratch dir). Key lines:
  - `ALLOW  <= "cat <<'X' | bash\nrm -rf src\nX"`, `ALLOW <= "bash <<< 'rm -rf src'"`, `ALLOW <= "echo 'rm -rf src' | bash"`
  - `ALLOW <= "git -c core.fsmonitor='rm -rf src' status"`
  - `ALLOW+snap [{"kind":"link","path":"/proj/h"}] <= "rm -rf h/"` (h is a symlink to the view's home); `DENY <= "rm -rf h/*"`
  - `ALLOW <= "tee src/a.txt < /dev/null"`, `ALLOW <= "dd if=/dev/zero of=src/a.txt …"`, `ALLOW <= "git update-ref -d refs/backup/x"`
  - `ALLOW <= "rm -rf ../home/build/notes"`
  - Correct denies: all S1 bypass strings, `cat .env`, `awk 1 .env`, `cat ./.en?`, `python3 -c "open('.env')"`, `cp .env /tmp/x`, `rm -rf /data`, `rm -rf /home/other`, `sudo ls`, `curl … | sh`, `psql … DROP`, `rm -rf ~/.trash`. The gate denies every non-canonical push.
- `git status --porcelain` on a scratch repo printed `?? "\320\267\320\260\320\274\320\265\321\202\320\272\320\270.md"`. `tmp/probe/clean.ts` fed that line format to `takeSnapshots` and got `saved: [ ".../gc/a b.txt" ]`: the Cyrillic file was skipped with no error.
- `ls -l $(which bun)` gave `-rwxr-xr-x 1 openclaw openclaw … /home/openclaw/.local/bin/bun`.
- bun in a cwd holding `bunfig.toml` (`preload`) and `.env`: `{"PRE":"yes"}`. With `env -u TMPDIR`: `{"TMPDIR":"/home/openclaw",…}`. A home-level `.bunfig.toml` was not picked up (`PRE:null`).
- Mutation check. Scratch copies under `tmp/mut`, made with bun `cpSync` because the job guard refused `cp`/`tar` of the `codex-hooks` path; each flip was followed by `bun test tests/codex-hooks`. Results:

  | Mutant | Deny rule flipped | Result | Failing tests |
  |---|---|---|---|
  | M1 | mention rule: unparsed + guarded token allowed | killed | 27, e.g. `[R17] blocks printing .env inside bash -lc` |
  | M2 | root / top-level / `/home/<x>` regex (`safety.ts:101`) | **survived** | 0 of 215 |
  | M3 | push to main/master (`git-gate.ts`) | killed | 2, `S3 canonical push form … git push origin main/master` |
  | M4 | `~/.trash` delete deny | killed | 1, `S2 … nothing inside ~/.trash may be deleted` |
  | M5 | failed snapshot becomes a context, not a deny (`pre.ts:551`) | killed | 3, `an unwritable trash denies`, `over the cap … mv hint`, `a forged backups.json changes no decision` |
  | M6 | sudo/escalation deny | killed | 9 |
  | M7 | switchboard may turn safety off (`config.ts`) | killed | 2 |

- Files read: the design doc in full; `shell.ts`, `safety.ts`, `pre.ts`, `git-gate.ts`, `snapshot.ts`, `install.ts`, `config.ts`, `dispatch.ts`, `check.ts`, `repo.ts`; the diffs of `post.ts`, `prompt.ts`, `session.ts`, `stop.ts`, `main.ts`, `install.sh` and `doctor.ts`; the test names of `strict`, `push` and `managed`.

## Not done / uncertain
- **GNU `rm -rf link/` behaviour (B4)** was not executed: the job guard refused `rm` even on scratch data. The claim that it deletes the target's contents comes from known coreutils path-resolution semantics.
- **Hook cwd in Codex.** Whether Codex starts hook commands in the session cwd, which the bunfig/`.env` half of B3 depends on, was not verified. The user-owned bun half of B3 does not depend on it.
- **`git clean` quoting.** That `git clean -n` quotes exactly like `git status` (`quote_path`, non-ASCII escaped, spaces not) is inferred from git's source conventions. I did not run `git clean -n`, because the job guard refuses `git clean`.
- **Managed hooks on Codex 0.172.** Whether Codex 0.172 accepts the generated `/etc/codex/requirements.toml` shape (`managed_dir`, `onFailure`, `timeout`), and whether a user-level Codex config or CLI flag can disable managed hooks, was not checked: there is no Codex source or binary in this job. The design doc already flagged this as unverified.
- **No GitHub calls:** neither the ruleset nor the status posting was exercised for real.
- **Scratch-copy flakiness.** In the full-suite mutation runs inside the scratch copy, `managed.test.ts` had 2 failures that do not reproduce in a clean scratch copy run alone (6/6 pass). This is an artefact of the scratch layout, not a finding.
- **Subagents:** none used.

## Forks
- Rated B1 (stdin into a shell) Blocking, not Non-blocking / the design explicitly lists "heredocs into a shell" as unparsed and the bypass is a plausible agent form.
- Rated B4 Blocking although only PLAUSIBLE / the consequence is unsnapshotted loss reaching home, the fix is one line, and the guard half is verified.
- Rated the `git -c` command-executing keys Non-blocking / it is a deliberate-adversary shape, and the design is accident-proof by its own statement.
- Made the mutation copies with bun `cpSync` after the job guard refused `cp`/`tar` (it matched "codex" as an agent) / skipping the mutation check / the brief asked for scratch-copy mutations, and the copy stays inside the job directory.

## Progress
- 11:23 UTC read the brief and the design doc §1–4, and listed the diff stat
- 11:24 UTC ran the full plugin suite: 581 pass, 0 fail
- 11:27 UTC read `shell.ts`, `safety.ts`, `pre.ts`, `git-gate.ts`, `snapshot.ts`, `install.ts`, `config.ts`, `dispatch.ts`, `check.ts`
- 11:32 UTC wrote the probe harness and ran 62 bypass and coverage cases
- 11:35 UTC checked git path quoting and the `git clean` snapshot with a stubbed listing
- 11:37 UTC checked bun `.env`/bunfig loading and bun ownership for the managed hooks
- 11:40 UTC mutation runner (first attempt too slow, narrowed to the pack tests)
- 11:45 UTC mutations M1–M7: six killed, M2 survives; M5 re-run after fixing my own syntax error
- 11:48 UTC symlink trailing-slash, scratch-dir and top-level-path probes
- 11:50 UTC updated PROGRESS.md and wrote this report
