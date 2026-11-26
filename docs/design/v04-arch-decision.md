## Summary
The brief asked for an architecture decision on the Tyrande v0.4 codex-hooks pack after the second dual BLOCK, not another patch round. I read both review reports and the guard sources, checked hook, sandbox and requirements options in the Codex source and the GitHub/Codex docs, and wrote the design. Decision: the pre-tool text hook stays as an accident guard with a narrow fail-closed rule, and the real guarantees move to GitHub (ruleset on main plus a required status), to hook-made snapshots instead of backup receipts, and to root-owned managed hooks. The Russian owner page is `report/v04-arch.html`, commit `8a131f5`; no code was changed and nothing was pushed.

## Findings / Changes

### 1. What a pre-tool text hook can and cannot enforce

- **Can enforce:** a recognised dangerous command written as plain commands (literal words joined by `&&`, `||`, `;`, `|`, literal redirects) meets a precondition. The hook knows the program and every argument.
- **Cannot enforce:** anything decided at run time. That covers variables, `$(...)`, globs, control flow, `eval`, scripts (`bash x.sh`, `make`, `npm run`), interpreters (`python -c`), `xargs`/`find -exec`, git config that changes a command's meaning, and a file written in one call and run in the next.
- **Where the line is:** the hook can guarantee "a recognised command in fully parsed form meets its precondition". It cannot guarantee "nothing destructive happens"; that is undecidable (Rice's theorem).
- **Why the patch loop never ends:** `codex-hooks/src/shell.ts:1-4` keeps unknown shapes as plain words, so `then` or `(` becomes the program name and every guard allows it.

**Pick: fail-closed, scoped by mention; not a program allowlist.**
- Strict grammar: only plain commands parse. Subshells, groups, keywords, substitutions, heredocs into a shell, `&` and variables in program position return `unparsed`.
- Unparsed and the raw text mentions a guarded token (`rm`, `rmdir`, `unlink`, `shred`, `truncate`, `-delete`, `git` + push/clean/reset/checkout/restore/branch, `gh`, DB clients, `sudo`, secret paths): deny with the hint "write it as plain commands, one per line".
- Unparsed with no guarded token: allow. It is the same opaque class as `python script.py`.
- Inside guarded commands, allowlist the form: for example only `git push [-u] <remote> <literal-branch>`.
- Program allowlist rejected: a full-access server agent has an unbounded program set, and allowlisted `python`/`make`/`npm` stay opaque.
- Deny on every unparsed form rejected: agents write loops and substitutions constantly, which would break the fixed "full autonomy" requirement.
- Precedents:
  - Codex's own parser accepts a "word-only commands sequence" or returns `None`, and says literal extraction "must not be used to prove that a command is safe" (`codex-rs/shell-command/src/bash.rs:22-29,126-132`).
  - The agent-jobs guard on this host refused three of my own commands in this job (variable directory, relative write target after `cd`, `python` wrapping git) with a "write it literally / as a plain command" hint.

### 2. Protections that move below the agent

**A. main on GitHub.**
- Ruleset on the default branch: require a pull request, block force pushes, restrict deletions, require a status check; empty bypass list.
- The status comes from a pack command (`codex-hooks check <sha>`): it makes a clean worktree at that exact sha, runs `scripts/check.sh` in the foreground and posts a commit status on that sha.
- GitHub then refuses a direct push or an unchecked merge whatever the command form.
- Limit: any token with push access can post a status, so a deliberate forgery stays possible unless the required check is pinned to a GitHub App as expected source. Accident-proof now; App pinning is the hardening step.
- Precondition: the agent's token is not a repo admin, otherwise it can edit the ruleset.

**B. Deletion: the backup is made by the hook.**
- Receipts are dropped. On a recognised deletion with literal targets the hook writes the snapshot to `~/.trash/<ts>-<call>/<abs path>`, verifies it, then lets the command run. A failed snapshot is a deny.
- Removal (`rm`, `rmdir`, `unlink`, `find -delete`, `git clean`): hardlink copy (`cp -al`), instant on one filesystem. This host is ext4, so no reflinks.
- In-place destruction (`> file`, `truncate`, `shred`, `mv -f`/`cp` onto an existing file): real copy.
- `git reset --hard`/`checkout --`/`restore` on a dirty tree: `git stash create` plus `update-ref refs/backup/<ts>`.
- `git branch -D`: `update-ref refs/backup/branches/<name>-<ts>`.
- `git clean`: snapshot of its own `-n` dry-run list.
- `apply_patch` deleting or overwriting a file: parse the patch header and snapshot first.
- Other filesystem or over a size cap: deny with an `mv … ~/.trash/` hint.
- `~/.trash` is never a delete target for the agent; a timer prunes it. Gitignored no longer means scratch. Paths go through `realpath` before classification.
- Deletions inside scripts and interpreters are invisible to any hook. The net for those is a periodic snapshot timer of workspace roots (`rsync -a --link-dest`, RPO = interval) plus an off-host backup; this residual risk is stated, not hidden.

**C. The hooks themselves (new finding, not in either review).**
- Codex defaults to fail-open on hook failure: `onFailure` is `continue` unless set to `block` (`HookFailurePolicy` in `codex-rs/core/config.schema.json`; `codex-rs/hooks/src/engine/failure_policy_tests.rs:379-403`). The docs say: "A PreToolUse error, timeout, or malformed response can let the tool run."
- So the pack's "fails closed" (`codex-hooks/src/entry.ts:96-106`) covers a caught exception only, not a timeout, a missing `bun` or an OOM kill.
- User-level hooks need trust, and changed ones are skipped until re-trusted. The agent has full access to `$CODEX_HOME/hooks.json`, the pack source and the switchboard (`enabled: {...}`), so one edit silently turns the guards off.
- Move the guards to managed hooks. Hooks from the system layer are `is_managed`, always enabled and need no trust hash (`codex-rs/hooks/src/engine/discovery.rs:1091-1108`). They live in `/etc/codex/requirements.toml` with `[hooks] managed_dir` (`codex-rs/config/src/loader/mod.rs:124,780`; `codex-rs/config/src/hook_config.rs:42-47`).
- Set `onFailure = "block"` and a `timeout` on the PreToolUse handler. Guard switches are not read from user-writable files.
- This also removes the manual trust step and the "full access before trust" window (opus Design 2).

**D. Secrets.**
- With full access no text hook can stop a script from reading `.env`.
- PostToolUse cannot rewrite shell output; its schema only has `updatedMCPToolOutput` (`codex-rs/hooks/schema/generated/post-tool-use.command.output.schema.json`).
- OS-level deny-read exists but is incompatible with full access: a managed `permissions.filesystem.deny_read` rejects `DangerFullAccess` (`codex-rs/core/src/config/permission_profile_catalog.rs:129-145`; `codex-rs/config/src/config_requirements.rs:2757-2778`).
- Contract for v0.4, in two parts:
  - Guaranteed: a secret never leaves to Telegram or logs. The bridge masks known secret values at egress, which does not depend on command form.
  - Best effort: the model does not read it. The hook denies any command naming a secret path unless the program is on a short non-printing allowlist (`test`, `[`, `ls`, `stat`, `chmod`, `grep -q/-c/-l`, `source`).
- The secret-path guard is an allowlist where today's `READERS` is a denylist (`safety.ts:29-31`).
- `shell_environment_policy` can keep keys out of the tool environment.

**E. Codex sandbox options not available here.** `[permissions.<name>.filesystem]` profiles (read/write/deny, `:workspace_roots`, globs) and `[rules] prefix_rules` with `forbidden` in requirements exist. They are optional extras, not load-bearing for v0.4, because the owner fixed full access.

### 3. Minimal redesigned v0.4

**Stays (text hook, fail-closed):**
1. Strict reader plus the mention rule. It replaces `parseCommand`'s lenient mode and `MAX_DEPTH` nesting; nested means unparsed.
2. Always-deny list: escalation (`sudo`, `su`, `doas`, `pkexec`, `run0`), catastrophic paths, force push, remote branch delete, history rewrite, `curl | sh`, destructive SQL on a remote DB.
3. Push guard in canonical form only: `git push [-u] <remote> <branch>`, branch not main/master, no `-c`, no other options, no bare `git push`. No receipts.
4. Secret-path allowlist guard.
5. Local destructive SQL: one canonical form (`psql -d <literal> -c '<sql>'`, sqlite file); sqlite gets a file snapshot. Postgres/MySQL DROP/TRUNCATE is denied in v0.4 until a hook-run dump exists.
6. Context hooks (inbox, recall, briefs, Stop hooks) unchanged.

**Replaced by system-level mechanisms:**

| Today | Becomes |
|---|---|
| Backup receipts (`post.ts:95-196`, `backups.json`) | Snapshot made by the hook |
| Check receipts (`pre.ts:39-66`, `post.ts:48-74`, `checks.json`) | `codex-hooks check` posting a GitHub status, required by the ruleset |
| Merge gate (`git-gate.ts:137-161`) | Ruleset |
| User-level hooks plus trust step | Managed hooks with `onFailure = block` |

**Dropped:** both receipt kinds, gitignored-as-scratch (`safety.ts:135`), `~/.trash` as a scratch root, the gate on feature-branch pushes, `--match-head-commit` parsing, `remote.<r>.push` and upstream resolution, and raw command text in turn and activity state.

**BLOCK findings closed by construction:**

| Finding | Closed by |
|---|---|
| sol `shell.ts:214`; opus 3a (keywords, subshells, groups, `!`, bare `>`) | Strict reader + mention rule |
| sol `pre.ts:16` (apply_patch deletion) | Patch-header snapshot |
| sol `git-gate.ts:77`, `repo.ts:47`; opus 3f; sol GraphQL merge; git half of 3a | Ruleset + canonical push form |
| sol `pre.ts:39`, `entry.ts:54` (`check.sh &`, relative state dir) | Check runner + GitHub status; no text receipts |
| sol `post.ts:95`, `repo.ts:72`; opus 3b, 3d, 3e | No receipts; `~/.trash` not deletable |
| opus 3c (`rm .env` with no backup) | Ignored-as-scratch dropped; file is snapshotted |
| sol `safety.ts:102` (symlinked parent, `mv -f`) | `realpath` + destination snapshot |
| sol `safety.ts:226` (false deny on `git -C /tmp/job clean`) | `git clean` no longer needs a receipt |
| sol `safety.ts:282` (psql `-d` conninfo, `-fmissing.sql`) | Single canonical SQL form |
| opus Design 2 (`install.sh:197`) | Managed hooks; full access written only after doctor confirms the guards are active |

Ordinary fixes, not architecture: sol `post.ts:40` / `prompt.ts:15` (structured log, scrubbed recall query) and sol `install.ts:39,59` (exact handler match, unique backup names).

### 4. Slice plan with acceptance tests

- **S0, owner, no code.** Ruleset on main, non-admin agent token, no passwordless sudo for the agent user.
  - Accept: `git push origin HEAD:main` with the agent token is rejected by GitHub; the agent token cannot edit the ruleset.
- **S1, strict reader.**
  - Every bypass string from both reports returns deny with the plain-commands hint: `if true; then rm -rf src; fi`, `( rm notes.md )`, `{ rm -rf src; }`, `! rm -rf src`, the `for … do rm` form, the subshell push forms.
  - `for f in a b; do echo $f; done` is allowed.
  - A hand-written corpus of 50 ordinary agent commands gives 0 denies.
- **S2, snapshot-before-delete (real temp filesystem).**
  - After the hook on `rm -rf src`, the trash holds the same tree (file count and hashes) and the command is allowed.
  - Trash unwritable: deny.
  - `rm .env` (gitignored) is snapshotted.
  - `> notes.md` on an existing file gives a copy with a different inode.
  - `rm` inside `~/.trash`: deny.
  - Symlinked `/tmp` parent: the real target is classified.
  - Over the cap: deny with the `mv` hint.
  - apply_patch delete is snapshotted.
  - `git clean -fdx` snapshots its dry-run list.
  - Dirty `git reset --hard` creates `refs/backup/*` whose diff to the pre-state is empty.
  - A forged `backups.json` changes no decision.
- **S3, push and check.**
  - Deny: `git -c remote.origin.push=HEAD:refs/heads/main push origin`, bare `git push`, `git push origin main`.
  - Allow: `git push origin feature/x` with no receipt.
  - `codex-hooks check <sha>` with stubbed `gh`: runs in a clean worktree at that sha, posts `success` only on exit 0, `failure` otherwise.
  - Doctor and session-sanity report a main branch without a ruleset.
- **S4, secrets and logs.**
  - Deny: `python3 -c "open('.env')"` and `cp .env /tmp/x`.
  - Allow: `test -f .env` and `grep -q KEY .env`.
  - An activity line holds tool, program names, verdict and exit, no command text.
  - The recall query is scrubbed.
- **S5, install.**
  - The installer writes the managed files to a staging directory and prints one `sudo install` line; it never runs sudo.
  - The generated TOML is snapshot-tested with `onFailure = "block"` and a timeout.
  - `enabled: {safety: false}` in the switchboard is ignored.
  - `KROT_CODEX_SANDBOX=danger-full-access` is written only after doctor sees the guards active.
  - Uninstall keeps a sibling handler that merely mentions the pack path.
  - Two installs in the same second leave two backups.
- **S6, optional later.** Snapshot timer; hook-run `pg_dump` for local DROP; GitHub App as pinned status source.

### Deliverable
- `report/v04-arch.html`, commit `8a131f5`: Russian, light theme, 480 px column, one inline SVG diagram, no external resources.

### Other notes
- The `senior-brainstorm` skill named in the brief is not installed in this job (only `markdown-new` and `perplexity-research`), so I worked without it.
- No instructions were found in the cloned repository or fetched pages.

## Evidence
- Local: `docs/reviews/v04-control-sol.md` and `v04-control-opus.md` in full; `codex-hooks/README.md`; `codex-hooks/src/{shell,pre,safety,post,git-gate,repo}.ts`; `entry.ts:80-106`; `install.sh:185-205`.
- `df -T` on the worktree: `/dev/vda1 ext4`.
- Codex source: `git clone --depth 1 --filter=blob:none --sparse https://github.com/openai/codex` into `<job>/tmp/sources/codex-src`, HEAD `af71942309704997f4bdc86c020717646423c080` (2026-11-26). Read only, nothing run. Files opened:
  - `codex-rs/core/config.schema.json` (`HookFailurePolicy`, `HookHandlerConfig`, `FileSystemAccessMode`, `SandboxMode`, `PermissionProfileToml`, `AskForApproval`)
  - `codex-rs/hooks/schema/generated/{pre,post}-tool-use.command.output.schema.json`
  - `codex-rs/hooks/src/events/pre_tool_use.rs`
  - `codex-rs/hooks/src/engine/discovery.rs:870-900,1091-1109`
  - `codex-rs/hooks/src/engine/failure_policy_tests.rs`
  - `codex-rs/config/src/{config_requirements.rs,requirements_exec_policy.rs,hook_config.rs,state.rs}`
  - `codex-rs/config/src/loader/mod.rs:120-140,780`
  - `codex-rs/core/src/config/{mod.rs:4590-4625,permissions.rs:280-330,permission_profile_catalog.rs:126-145}`
  - `codex-rs/shell-command/src/bash.rs` (doc comments)
  - `codex-rs/execpolicy/README.md`, `codex-rs/linux-sandbox/README.md`, `docs/config.md`
- Web, through one `web-fetch` subagent (its quotes relayed, not re-opened by me):
  - GitHub "Available rules for rulesets": "Block force pushes… enabled by default"; "The pull request doesn't necessarily have to be approved, but it must be opened"; "select an app as the expected source of status updates".
  - GitHub REST commit statuses: `POST /repos/{owner}/{repo}/statuses/{sha}`; "Users with push access in a repository can create commit statuses for a given SHA."
  - GitHub REST rules: `POST /repos/{owner}/{repo}/rulesets`.
  - Codex hooks docs (developers.openai.com/codex/hooks, 308 to learn.chatgpt.com/docs/hooks): "Non-managed hooks must be reviewed and trusted before they run."; "Multiple matching command hooks for the same event are launched concurrently…"; "A PreToolUse error, timeout, or malformed response can let the tool run."
  - Codex config reference: filesystem access `"read" | "write" | "deny"`; "glob subpaths such as `"**/*.env"` can deny reads".
- Verified versus inferred: the Codex facts are verified at source HEAD. The design itself (mention rule, hardlink snapshots, check runner, value-based egress masking) is my inference and was not prototyped.

## Not done / uncertain
- **Installed Codex version.** The pack targets Codex CLI 0.172.0, and my Codex facts come from today's `main`. Not verified for 0.172: `onFailure`, `timeout`, `updatedInput`, `[hooks] managed_dir`. The README says 0.172 rejects `permissionDecision: allow`, so the design deliberately does not rely on `updatedInput`. The coder must check the binary's embedded schema first; if `onFailure` is missing, the fail-open-on-timeout gap stays and doctor must say so.
- **GitHub plan and permissions.** The fetched pages did not confirm whether rulesets work on private repos on the owner's plan, or the fine-grained permission names for statuses and rulesets. I did not check which token the Tyrande agent uses or whether it is admin.
- **`/etc/codex/requirements.toml` layout.** The `[hooks]` shape is read from struct definitions, not from a working example. Whether adding requirements changes other defaults was not checked.
- **`ignore_default_excludes` default.** The docs wording is contradictory and I did not resolve it in source.
- **PreToolUse coverage.** That it fires for `apply_patch` and MCP tools comes from the docs summary and one unit test, not from the core dispatch code.
- **User-level deny profile.** Whether a user-level profile with `:root = "write"` plus deny globs is enforced was not determined.
- **Existing redactor.** I did not read `plugin/src/safety/redact.js`; "the bridge masks known values at egress" may need new work beyond the current shape-based redactor.
- **Sudo.** Whether the agent's unix user has passwordless sudo is unknown (outside the job directory).
- **Same-user limit.** Trash, snapshots and the GitHub token sit under the agent's own unix user. The design is accident-proof, not adversary-proof; closing that needs a second unix user or a GitHub App.
- **Estimates.** Hook-side snapshot cost on large trees (hardlinking hundreds of thousands of files against a hook timeout) is unmeasured; the cap values are placeholders. The "0 false denies on 50 commands" target is a proposed test.
- **HTML check.** Not run through `ui-check` or a browser (no Playwright or server in this job); the layout was checked by reading only.
- **Subagents.** One used (`web-fetch`, docs above). Its answers on the config reference were partial: the page tail and the requirements section were not read.

## Forks
- Narrow fail-closed (unparsed + guarded token → deny) with canonical forms for guarded commands / program allowlist, or deny on every unparsed form / the first is impossible with full server access, the second breaks the fixed autonomy requirement.
- Hook makes the snapshot itself, hardlinks for removal and real copy for overwrite / keep receipts and harden their verification / a receipt is a claim about command text and five forgeries are already known; a snapshot is checked on disk.
- Receipt lives as a GitHub commit status posted by a pack command with the agent's token / GitHub App as pinned source now / the App closes deliberate forgery but adds owner setup and a private key; kept as the S6 hardening step.
- Keep `danger-full-access`, with secrets guaranteed at egress only / switch to a permission profile with deny-read / the owner fixed full access and Codex rejects managed deny-read with full disk write.
- Local Postgres/MySQL DROP/TRUNCATE denied in v0.4 / hook runs `pg_dump` itself now / a dump-by-hook needs connection parsing and time limits that would not fit one coder pass; sqlite is covered by the file snapshot.

## Progress
- 10:35 UTC read the brief, both review reports and the hooks README
- 10:37 UTC read `shell.ts`, `pre.ts`, `safety.ts`, `post.ts`, `git-gate.ts`, `repo.ts`, `entry.ts`, `install.sh`
- 10:38 UTC sparse-cloned openai/codex into the job temp dir (af71942)
- 10:39 UTC verified hook failure policy, managed hooks, requirements, permission profiles, deny-read versus full access, bash.rs parsing rule
- 10:40 UTC web-fetch subagent: GitHub rulesets and statuses docs, Codex hooks and config docs
- 10:41 UTC fixed the design: three layers, guard list, finding mapping, slices
- 10:42 UTC wrote `report/v04-arch.html`, committed `8a131f5`
- 10:43 UTC updated PROGRESS.md and wrote this report
