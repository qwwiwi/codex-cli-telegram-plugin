## Summary
Verdict: BLOCK
I did a control review of the fix diff `1476e65..dd7fee7`. I checked whether every Blocking item from the two R3 reports (`docs/reviews/v04-r3-opus.md` and `docs/reviews/v04-r3-sol.md`) is closed, broke each fixed guard in a scratch copy to see whether a test catches it (38 single mutants plus 4 combined ones), and judged the author's three residuals. Most of the conditions are closed and most mutants make a test fail. Three things are still open:
- **`git clean -q`:** the snapshot is empty and the files are lost. This is new, and it is reproduced data loss.
- **`git reset --hard`:** an untracked file that collides with a tracked one is still lost. This is part of sol's Blocking item 3.
- **Full access:** it outlives the guards. `--uninstall` keeps `danger-full-access`, and the bridge never re-checks the guards. This is residual 1 and part of sol's Blocking item 1.

## Findings / Changes

**Risky areas:** guard/sandbox and permissions (managed hooks, the full-access switch), data deletion (snapshots, git clean and reset), secrets (secret-path allowlist, activity log). I reviewed these first. No money, migrations or outward sends.

### 1. Delivered: each R3 Blocking condition

**Opus R3**
- **B1 (stdin shells): closed.**
  - Where: `shell.ts:757-760`, `safety.ts:564-569`.
  - 29 probe forms tried. Pipe, here-string, heredoc, `"bash"`, `env`/`xargs`/`nice`/`timeout`/`busybox` wrappers, `bash -`, `-x`, `-o`, `0<<<`, `sh < file` and `r''m` are all denied.
  - Still allowed: `echo 'mv a b' | bash`, `': > f'` and `'cp /dev/null f'`. Their verbs are outside the design's guarded-token list (design §1), the same as the shell `-c` forms. Not a regression.
- **B2 (git clean, non-ASCII names): closed.** Where: `snapshot.ts:131-140`, `:156-157`. Probe p3: `заметки.md`, `a"b.txt` and `tab\tname.txt` are all snapshotted with `git clean -fd`.
- **B3 (user-owned bun, bunfig preload, `.env`): closed for the persistent swap.**
  - The launcher does `cd`, `env -i`, `--no-env-file`, `--config` (`install.ts:113-118`).
  - A copy of bun is installed root-owned, and ownership is checked (`install.ts:323`).
  - The self-test runs from a hostile working directory.
  - What remains is residual 3 (the staging window), below.
- **B4 (`rm -rf link/`): closed.** Where: `safety.ts:341`, tested in `r3fix.test.ts`.

**Sol R3**
- **1. Live, protected guards before full access: open.**
  - Closed parts: self-test, protected runtime, checks of the exact commands in `requirements.toml`, removal of a stale full-access line.
  - Open part: the "startup check" sol asked for (`plugin/src/codex/server.ts:489`). Details under Code, finding 3.
- **2. Unsupported shell forms: closed.** Quoted command word in a subshell, quoted shell with a heredoc, `printf "$(date)" > notes.md`, and a shell call that starts with `apply_patch` are all handled (`safety.ts:517-530`, `pre.ts:313`).
- **3. Snapshots bound to the real targets: open.**
  - Closed: `env -C`, a `cd` that may fail, `find -exec` with a sibling path, `truncate` through a symlink, quoted dry-run entries, `-ff` force level.
  - Open: "stash create omits untracked files that a hard reset can displace". The diff does not touch this; it still reproduces (Code, finding 2).
- **4. Canonical push and full ruleset: closed.** Where: `git-gate.ts:46-47`, `install.ts:178-181`.
- **5. Attached SQL forms: closed.** Where: `safety.ts:411-413`.
- **6. Secret operand roles and scrubbed activity: closed.** Where: `safety.ts:421-458`, `post.ts:285`.
- **7. Malformed PreToolUse fails closed: closed.** Where: `entry.ts:32-33`.

### Mutation check (scratch copy in the job's `tmp/mut`, `bun test tests/codex-hooks`)
- **Caught by a test (31 of 38):**
  - every stdin-shell mutant (4);
  - every snapshot-target mutant (10);
  - clean `-f` dropped;
  - every launcher mutant except `--no-env-file`;
  - self-test skipped, marker unchecked, allow-all accepted;
  - bun ownership unchecked;
  - stale full-access line kept;
  - ruleset status not required;
  - push wrapper, attached SQL, `cp -t`, grep flags, activity scrub, malformed envelope.
- **Not caught by any test (7 of 38):**
  - The quotePath / decoder / missing-path guards in git clean, mutated one at a time. These layers back each other up: quotePath on plus decoder off is caught. With quotePath off kept, decoder off plus missing-path skip is not caught.
  - Unknown dry-run line skipped.
  - `--no-env-file` removed (covered in practice by the `cd`).
  - Self-test `ls` check removed.
  - Check of the TOML command lines removed.
  - Ruleset `deletion` not required; ruleset `non_fast_forward` not required.

  These are test gaps (Non-blocking). The guard code is present, and I checked each one by reading it.

**Author's residuals**
- **No guard re-check at bridge startup (`server.ts:489`): Blocking.** See Code, finding 3.
- **Self-test does not prove Codex loads `/etc/codex/requirements.toml`: Non-blocking.** It can only be shown by a Codex run, and the README says to check `hooks/list`. But the installer removes the user-level hooks once the guards look active, so if Codex ignores the file there are no guards at all. Fix: when `--full-access` is written, print the `hooks/list` step, or have doctor check `hooks/list` for the managed hooks.
- **Staging folder owned by the agent user: Non-blocking.**
  - The agent could swap `~/.codex/managed-hooks/{bun,codex-hooks.js}` before the owner runs sudo.
  - Also, the "root-owned bun" is a copy of the agent-owned `~/.local/bin/bun` (`install.ts:235`).
  - Exploiting either takes a deliberate attack inside a short window, and the design defends against accidents.
  - Fix: print the sha256 of each staged file and check it in the sudo line.

### 2. Design
The fixes follow `docs/design/v04-arch-decision.md`:
- the mention rule for unparsed lines;
- the snapshot recipes in §2;
- the S5 rule "full access only behind active guards", except where the full-access switch outlives the guards (finding 3).

### 3. Code
1. **Verified, new, data loss: `git clean -q` takes an empty snapshot.**
   - Where: `codex-hooks/src/safety.ts:238`.
   - Cause: the dry-run arguments keep `-q`/`--quiet`, and `git clean -n -q` prints nothing. So `cleanList` returns `[]` and the hook allows the command.
   - Repro (probe p3, real repo): `git clean -fdq`, `git clean -fd -q` and `git clean --quiet -fd` all return `{}` with 0 snapshots, while `git clean -fd` snapshots all 3 files.
   - Fix: strip `q` the same way `i` is stripped (`.replace(/[iq]/g,'')`), and filter `--quiet` too.
   - brief gap: sol's text said "preserve or reject cleanup options"; an explicit list of clean options to check would have caught `-q`.
2. **Verified, still open (sol 3): a hard reset loses an untracked file that collides with a tracked one.**
   - Where: `codex-hooks/src/safety.ts:234`.
   - Repro (probe p2):
     1. Commit A contains `x.txt`; commit B removes it.
     2. Create an untracked `x.txt` with "MY UNTRACKED WORK".
     3. Run `git reset --hard A`.
   - Result: the hook returns `{}`. The `refs/backup` stash holds no `x.txt` (`git show` exit 128). The file now reads "old tracked".
   - Fix: before reset or checkout, plan a `copy` of every untracked path that exists in the target tree (`git ls-tree -r --name-only <target>` intersected with `git ls-files -o`), or deny when there are any.
3. **Verified, still open (sol 1 and residual 1): full access outlives the guards.**
   - Where: `codex-hooks/src/install.ts:108` and `plugin/src/codex/server.ts:489`.
   - Repro (probe p4): `uninstallHooks` on an env file with `KROT_CODEX_HOOKS=1` and `KROT_CODEX_SANDBOX=danger-full-access` leaves `KROT_CODEX_SANDBOX=danger-full-access`.
   - Consequence: the owner then follows the printed `sudo rm … requirements.toml` step, the bridge restarts with `dangerFullAccess`, and no hooks run (the user-level hooks were removed earlier).
   - Fix, either one: uninstall removes `FULL_ACCESS_FLAG`, or the bridge runs `guardsActive()` at startup when the sandbox is `danger-full-access` and falls back to `workspace-write`. The startup check covers every path.
4. **Test gaps from the mutation check (Non-blocking):** listed under Non-blocking below.

**Other checks**
- Gate artifact: `sources/` does not exist in this job, so there is no gate-results file. I ran the gate myself at the reviewed head (Evidence).
- No executor Forks section to check.
- No UI in the diff.

### Blocking
- `codex-hooks/src/safety.ts:238`: `git clean -fdq` / `--quiet` gives an empty dry-run list, so untracked files are deleted with no snapshot. Strip `q`/`--quiet` from the dry-run arguments.
- `codex-hooks/src/safety.ts:234`: `git reset --hard <rev>` overwrites an untracked file that collides with a tracked one, and the stash snapshot omits it. Sol R3 Blocking item 3 is still open.
- `codex-hooks/src/install.ts:108` and `plugin/src/codex/server.ts:489`: `--uninstall` keeps `KROT_CODEX_SANDBOX=danger-full-access`, and the bridge never re-checks the guards, so full access runs with no hooks. Sol R3 Blocking item 1 is still open.

### Non-blocking
- `codex-hooks/src/install.ts:235`: the staged bun is a copy of the agent-owned bun, and the agent owns the staging folder until sudo runs. Print sha256 sums and check them in the sudo line.
- `codex-hooks/README.md` and the installer's full-access message: before writing `danger-full-access`, show or enforce the `hooks/list` check that Codex loads `requirements.toml`.
- `codex-hooks/src/install.ts:181`: no test needs `deletion` or `non_fast_forward`; both mutants were not caught.
- `codex-hooks/src/install.ts:321`: no test points `requirements.toml` at another command; removing that check was not caught, and it is the check that stops a return to the B3 bypass.
- `codex-hooks/src/install.ts:302`: no test for a launcher that denies everything; removing the `ls` check was not caught.
- `codex-hooks/src/snapshot.ts:139`: with quotePath off kept, no test covers a git-quoted name (`"` or tab) or an unknown dry-run line; the decoder plus missing-path mutant and the unknown-line mutant were not caught.
- `codex-hooks/src/install.ts:117`: the self-test cannot see `.env` loading (`TMPDIR=/` does not change the `rm -rf /` decision); removing `--no-env-file` was not caught.

## Evidence
- `cd plugin && bun install --frozen-lockfile --ignore-scripts`: 108 packages.
- `agent-jobs gate run --head HEAD --repo . -- bun test --cwd .`: 623 pass, 0 fail. `gate: bun test --cwd . at dd7fee7eb51dc1d2d74e1ca9433680577aea57d0`, `exit=0`.
- Probe `tmp/probe/p1.ts` (stdin-shell forms): output quoted under Delivered, B1.
- Probe `tmp/probe/p2.ts` (reset collision): `hook: {}`, `x.txt now: old tracked`, `x.txt in stash: 128`.
- Probe `tmp/probe/p3.ts` (git clean):
  - `git clean -fd => {} | snapshotted: ["a\"b.txt","tab\tname.txt","заметки.md"]`
  - `git clean -fdq => {} | snapshotted: []`, and the same for `-fd -q` and `--quiet -fd`.
- Probe `tmp/probe/p4.ts` (uninstall): env file after uninstall is `"KROT_CODEX_SANDBOX=danger-full-access\n"`.
- Mutation runs `tmp/probe/mut.ts` and `mut2.ts` on the copy in `tmp/mut`: one KILLED/SURVIVED line per mutant (summarised under Delivered). Each file was restored after its run.
- Files read: both R3 reports, the full source diff, the test diff, `install.ts` uninstall and CLI, `server.ts:470-505`, and the design-doc lines on reset.

## Not done / uncertain
- No real Codex run, so I could not confirm that Codex loads `/etc/codex/requirements.toml` or runs the launcher with `onFailure = block`.
- No real root install. Ownership checks were exercised only through the injected `owned` callback in the tests.
- I did not re-run sol's in-memory fixtures one by one; their cases are covered by the new tests and the mutants.
- The B3 stdin probes do not cover interpreters such as `python - <<EOF`; the design treats scripts as opaque.
- The rating of the reset collision rests on it being named inside sol's Blocking item 3. If the orchestrator reads that item as only cleanup and target binding, it becomes Non-blocking data loss.

## Forks
- Rated residual 1 Blocking / Non-blocking / sol's Critical item asked for a startup check, and p4 shows a realistic owner path to full access with no guards.
- Rated the `git clean -q` loss Blocking although it is a new scenario / Non-blocking under the stop rule / the stop rule allows Blocking for reproducible data loss, and sol's item asked for cleanup options to be preserved or rejected.
- Treated the surviving git clean layer mutants as test gaps / Blocking guard failures / the combined mutants show the layers back each other up, and the failure mode is a deny, not a loss.
- Ran mutants on the `tests/codex-hooks` subset / the full suite / these are the only tests that import `codex-hooks/src`, and it is faster.

## Progress
- 12:34 UTC Read the R3 reports and the fix diff.
- 12:35 UTC bun install and gate run: 623 pass, exit 0 at dd7fee7.
- 12:37 UTC Stdin-shell probe p1: 29 forms.
- 12:39 UTC Read README and commits; reset-collision repro p2 (open).
- 12:40 UTC Mutation run, 38 mutants, plus 4 combined git clean mutants.
- 12:42 UTC Git clean quoting and `-q` probe p3 (new data loss); uninstall probe p4.
- 12:43 UTC Wrote PROGRESS.md and this report.
