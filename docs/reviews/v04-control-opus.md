## Summary
Verdict: BLOCK

This was a control review of 352c88a..cbe8be2: were the earlier cited blocks fixed, and is the new backup-before-delete guard sound. B1 is fixed: the gate now checks every pushed sha and every destination. B2 is fixed too: there is one clean commit with no private literals, and its tree equals rc3. Every item listed in the fix commit message holds when probed through the real modules, and the codex-hooks tests pass.

The new deletion guard can be skipped with plain shell syntax. Its receipts also allow deletions that real backups never covered, so files can be deleted with no backup. Three Blocking findings, all reproduced.

## Findings / Changes

**Risky areas touched:** guard/sandbox (deletion guard, git gate, fail-closed main), data deletion, secrets (masking, gbrain key over http), auth (check receipts that stand in for the merge approval), and the installer, which now defaults to full sandbox access. I reviewed all of these first.

### 1. Delivered
- **B1** (git gate checked HEAD, not the pushed refs): **closed**.
  - Every source goes through `revParse(<src>^{commit})`, and a ref it cannot resolve is denied (`codex-hooks/src/git-gate.ts:123-129`).
  - Destinations come from explicit refspecs, `remote.<r>.push` and upstream (`git-gate.ts:81-105`).
  - `main`, `heads/main`, `refs/heads/master`, `+main`, `HEAD:main` and `--repo origin main` are all denied (probes).
  - `git push origin feature/x` whose commit has no receipt is denied; HEAD with a receipt is allowed.
- **B2** (private host and agent id in branch history): **closed**.
  - `git log ab6f926..tyrande/v04-clean` returns exactly `2614618`.
  - The tree of `2614618` and of `tyrande/v04-rc3` is the same, `83995f35`; `v04-rc3` = `cbe8be2`.
  - `git grep -i 'orgrimmar|tyrande' 2614618` finds nothing.
  - Added lines contain no IPs, `openclaw`, `thrall` or `dashi`; the endpoints are `gbrain.example.com`.
  - The author is `agent-jobs <qwwiwi@users.noreply.github.com>`.
- **N1–N8, S1, S2**: I don't have the earlier report's list, so I checked every fix the commit message claims through the real `dangerReason` and `gitGate`. All of these are **closed**, each denied as intended:
  - `eval`, `env -S`, `su`, `pkexec`, `run0`, `busybox sh`
  - `base64 -d | sh`, nesting deeper than the reader follows, `bash -c "$X"`
  - `rm -rf` of `~`, `/home/u`, `/home`, `..`, `.`, `/usr/lib/x`
  - `cat < .env`, `cat .e*`, `source .env && echo`, `export -p`
  - remote `psql` DROP/DELETE via conninfo, URL, `-h -f` and `< file`; local DROP without a dump
  - `--git-dir`, `--work-tree` and `--namespace` pushes, `-c alias.*`
  - `gh pr merge` without, or with an unreceipted, `--match-head-commit`
  - `gh api …/merge` without `sha`, with a variable `sha`, or with `--input`
  - commit followed by push in one line, `--all`, glob refspecs, `:branch`
  - the `time`, `nohup`, `command`, `exec` and `VAR=` wrappers
  - Code read: `main.ts`/`entry.ts:96-106` fail closed (deny, exit 2); http with the gbrain key is refused off loopback (`mcp.ts:37-52`); the installer keeps other handlers in mixed groups and backs up hooks.json (`install.ts:41-62`); the Stop baseline (`stop.ts:37-42`); `learning/` is created only in the workspace (`prompt.ts:27-31`).
- **New backup-before-delete guard**: partly met. See 3a–3c.

### 2. Design
- **Gitignored files count as scratch** (`codex-hooks/src/safety.ts:135`, `safety.ts:386`). The commit says deletion needs "scratch targets or a backup receipt". In code, "scratch" includes anything git ignores, and that covers `.env`, local databases and uploads. See 3c.
- **Fresh install gets full access even without hooks** (`install.sh:197`). Every fresh `never` install gets `danger-full-access`, even with `--no-hooks`. Even with the hooks installed, Codex runs them only after a manual trust step, which doctor merely reports. Until then the agent has full access, no approval cards and no guards. Non-blocking (the owner's stated choice). Minimal fix: write that line only when `hooks == 1`, and tell the user loudly that protection starts only after trust.

### 3. Code

**3a. Shell keywords skip the deletion guard and the git gate entirely.** Verified by probe; pre-existing in the reader, but it defeats the new guard.
- Where: `codex-hooks/src/shell.ts:150` (`program()`), used by `safety.ts:399` and `git-gate.ts:172`.
- What happens: the reader treats words like `then`, `do`, `(`, `{` and `!` as the program name. Both guards then see a program called `then` and allow it.
- Reproduced through the real modules:
  - `if true; then rm -rf src; fi`, `( rm -rf src )`, `{ rm -rf src; }`, `! rm -rf src` and `for f in a; do rm -rf src; done` → safety: **allow**. Plain `rm -rf src` → DENY.
  - `if true; then git push origin main; fi` and `( git push origin main )` → gate: **allow**.
- Consequence: an `if … then rm …` line, which agents write routinely, deletes without a backup. The same trick pushes to main without a green check.
- Minimal fix: in `program()` (and the `cd` tracking at `shell.ts:224`), strip leading reserved words (`if then elif else do while until ! { ( time`) and a leading `(` stuck to a word. Treat any other unknown leading `(` or `{` as too deep, which denies.

**3b. A git-only backup becomes a receipt for the whole repo, so untracked and ignored files can be deleted.** Verified by probe through `recordBackup` → `safetyView` → `dangerReason`.
- Where: `codex-hooks/src/post.ts:146-149`, combined with the parent walk in `safety.ts:108-114`.
- What happens: a successful `git stash` or `git branch backup/*` records the repository's top folder as backed up. Every path under it then passes the check.
- Reproduced:
  - `git stash` (no `-u`) → `git clean -fd` **ALLOW**. A plain stash does not save untracked files, so `git clean` deletes them.
  - `git branch backup/x` → `rm -rf newdir` (untracked) **ALLOW**.
  - `git stash push -u` → `git clean -fdx` **ALLOW**. `-u` does not save ignored files.
  - `git stash` on a clean tree exits 0 and also gets a receipt.
- Consequence: reproducible loss of uncommitted, untracked and ignored files right after a so-called backup.
- Minimal fix: use a separate receipt kind for git backups (for example `git:<top>`) that only `reset --hard`, `checkout --` and `restore` accept. `git branch -D` should accept only `backup/<that branch>`. `git clean` should accept only `stash -u`, or `-a` when `-x` is given. `rm` must ignore git receipts.

**3c. Gitignored paths are deleted with no backup at all.** Verified by probe.
- Where: `codex-hooks/src/safety.ts:135`.
- Reproduced: with `.env` and `data` gitignored, `rm .env` and `rm -rf data` → **ALLOW** with no receipt.
- Consequence: keys in `.env`, local SQLite files and uploaded data are lost. These cannot be rebuilt.
- Minimal fix: let only the `SCRATCH_DIRS` and tmp rules count as scratch. At the very least, exclude `isSecretPath` targets and directories from the ignored shortcut.

**3d. Receipts can be issued with nothing actually copied.** Verified by probe; Non-blocking (needs an unusual command).
- Where: `codex-hooks/src/post.ts:95-122`.
- Reproduced: each of these records a receipt, after which `rm -rf src` is **ALLOW**:
  - `rsync -a -n src ~/backups/` and `rsync -a --dry-run …`
  - `cp -a --attributes-only src ~/backups/`
  - `tar czf ~/backups/s.tgz --exclude=* src`
- Minimal fix: refuse receipts for `-n`, `--dry-run`, `--attributes-only`, `--exclude*` and `--no-recursion`.

**3e. A receipt can name `/` or the home folder.** Verified by probe; Non-blocking.
- Where: `codex-hooks/src/post.ts:164`.
- Reproduced: `tar czf ~/backups/r.tgz --exclude=* /` records `/`. Every non-catastrophic delete anywhere is then allowed for 60 minutes. A real `tar` of `~` likewise makes `rm -rf ~/backups` allowed, which deletes the backup just made.
- Minimal fix: never record a receipt for a path where `catastrophic()` is true, and never let a receipt cover `~/backups` or `~/.trash` themselves.

**3f. With no arguments, the gate assumes the push goes to `origin`.** Not probed; found by reading the code. Non-blocking.
- Where: `codex-hooks/src/git-gate.ts:77-88`.
- What happens: `git push` with no arguments actually uses `branch.<b>.pushRemote` / `remote.pushDefault`. If that remote's push refspec maps to `main`, the gate never sees it.
- Fix: resolve the remote the way git does, through `git config branch.<b>.pushRemote` and `remote.pushDefault`.

**Brief gap (3a–3c):** the executor's brief named the deletion forms and backup kinds, but it never asked for a check of compound commands (`if`, subshells, groups). It also never said what a git-level backup must not cover, or that gitignored ≠ disposable.

### Blocking
- `codex-hooks/src/shell.ts:150`: `if …; then rm -rf src; fi`, `( rm -rf src )`, `{ …; }` and `!` skip the deletion guard, and the same forms skip the git gate. Strip reserved words and subshell or group openers, or deny them.
- `codex-hooks/src/post.ts:146`: a `git stash` or `git branch backup/*` receipt covers the whole repo, so `git stash` then `git clean -fd`, or `rm -rf <untracked>`, deletes unsaved files. Scope git receipts to git-level discards only.
- `codex-hooks/src/safety.ts:135`: gitignored targets (`.env`, data folders) are deleted with no backup. Drop the ignored shortcut, or exclude secrets and directories from it.

### Non-blocking
- `codex-hooks/src/post.ts:116`: `rsync -n`/`--dry-run` and `cp --attributes-only` record a receipt without copying. Refuse them.
- `codex-hooks/src/post.ts:95`: `tar --exclude=*` / `--no-recursion` record a receipt for an empty archive. Refuse them.
- `codex-hooks/src/post.ts:164`: receipts for `/` or `~` unlock almost all deletes, including `~/backups`. Never record catastrophic paths.
- `codex-hooks/src/git-gate.ts:77`: an argument-less push ignores `pushRemote` / `pushDefault`. Resolve the remote like git does.
- `install.sh:197`: `danger-full-access` is written even with `--no-hooks`, and is live before the hooks are trusted. Make it conditional on `hooks == 1` and warn until trust is confirmed.

## Evidence
- `git log --oneline ab6f926..tyrande/v04-clean` returned only `2614618`.
- `git rev-parse` gave tree `83995f35…` for both `tyrande/v04-clean^{tree}` and `tyrande/v04-rc3^{tree}`; `v04-rc3` = `cbe8be2`.
- `git grep -n -i -E "orgrimmar|tyrande" 2614618` found nothing. The added lines grepped for IPs and private names show only `example.com` and `127.0.0.1`.
- Tests: plain `bun test` is refused by the job guard, so I ran them through the gate: `agent-jobs gate run --head cbe8be2 --repo . -- env MANIFEST_CHECKLIST=<job>/tmp/checklist.md MANIFEST_BUN_TEST_ARGS=tests/codex-hooks scripts/manifest-check.sh`. Output: `bun test exit 0`, `tsc --noEmit exit 0`, R17 ok, `gate: env exit 0 after 6.971s`.
- Probes are in the job folder under `probes/`. Each run was `agent-jobs gate run --head cbe8be2 -- bun probes/probe.ts probes/casesN.txt` (exit 0).
  - `probe.ts` calls the real `dangerReason` and `gitGate`, with a fake view: HEAD = `a…` has a receipt, other refs = `b…` have none.
  - `probe2.ts` calls the real `recordBackup` → `safetyView` → `dangerReason`, with a fake runner and a state folder in the job folder.
  - Key output lines are quoted in Findings 3a–3e (for example `"if true; then git push origin main; fi" | safety: allow | gate: allow` and `"git stash" => receipts ["/home/u/proj"] | then "git clean -fd" : ALLOW`).
- Code read: `git-gate.ts`, `safety.ts`, `shell.ts`, `repo.ts`, `pre.ts`, `post.ts`, `state.ts`, `types.ts`, plus the diffs of `entry.ts`, `dispatch.ts`, `mcp.ts`, `prompt.ts`, `session.ts`, `stop.ts`, `secrets.ts`, `main.ts`, `install.ts` and `install.sh`.

## Not done / uncertain
- I did not have the earlier review's N1–N8 / S1 / S2 list; no file in the job folder holds it. I checked them through the fix list in the commit message instead. Any earlier item not named there is unverified.
- `sources/` has no `<job id>-gate-results.json`, so there is no gate artifact from the job under review. My own gate run at `cbe8be2` is green.
- I did not run the hooks inside a real Codex. The Codex hook contract (exit 2 with JSON on stdout) and the exact `tool_response` exit-code format were not checked against Codex itself.
- 3a is pre-existing in `shell.ts`, not new in this diff. I file it Blocking because it reproducibly defeats the new deletion guard.
- Tests only `tests/codex-hooks`; I did not run the rest of the plugin suite, including `tests/codex/setup.test.ts`, which this diff touches.
- 3c is a deliberate design choice (the code comment at `safety.ts:124` says so). The owner may accept it; I file it Blocking because `rm .env` with no backup is real data loss.
- I used no subagents.

## Forks
- I checked N1–N8 / S1 / S2 against the claims in the fix commit, not the original list, which was unavailable / rejected marking them unverifiable / every claimed fix can be reproduced through the real modules.
- 3a (pre-existing reader bug) is Blocking, not Non-blocking / filing it as out of scope / it reproduces data loss through the new guard, which the brief puts in scope.
- 3d and 3e (receipt forgery) are Non-blocking / Blocking / they need an unusual command, while 3b loses data through ordinary agent commands.
- I ran probes through `agent-jobs gate run` with case files that spell git as a placeholder / running bun directly / the job guard refuses bun when its arguments contain git text.

## Progress
- 10:26 UTC read the brief and job folder; listed the diff (24 files)
- 10:27 UTC verified B2: one commit on `ab6f926`, tree = `v04-rc3`, no private literals
- 10:28 UTC ran the codex-hooks tests through the gate: bun test 0, tsc 0
- 10:29 UTC read `git-gate.ts`, `repo.ts`, `safety.ts`, `post.ts`, `pre.ts`, `shell.ts`
- 10:30 UTC probed safety and gate: found the shell keyword bypass; B1 cases closed
- 10:30 UTC probed backup receipts: stash/branch repo-wide, ignored paths, dry-run/exclude forgery
- 10:31 UTC probed the commit's fix list (cases3): all closed; reviewed the entry, mcp, install and install.sh diffs
- 10:31 UTC wrote PROGRESS.md and this report
