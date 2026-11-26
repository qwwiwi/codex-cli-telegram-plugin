## Summary

Verdict: BLOCK  
Risky areas reviewed first: authorization, hook trust, deletion, secrets, external sends, and concurrent receipt writes.  
Reviewed `352c88a..cbe8be2` at `cbe8be2061ce2911423e0fe5e38b902edd196876`. All 123 guard tests passed. Additional fixtures reproduced unsafe allows, forged receipts, and a false deny.

## Findings / Changes

### Delivered

- **Closed:** Explicit push source SHAs, `heads/main`, `--git-dir`, inline aliases, and REST merges (`codex-hooks/src/git-gate.ts:91,123,152,175`). Default push and probe failure remain **open**.
- **Closed:** Clean-tree and pre-run SHA comparisons (`codex-hooks/src/post.ts:61`). Exact execution, external receipt storage, and raw command persistence remain **open**.
- **Closed:** Bearer transport, normal installer siblings, uninstall, and per-handler trust. Doctor matches `HookMetadata.command` exactly. Loopback HTTP is acceptable for a trusted local listener. (`codex-hooks/src/mcp.ts:37,59`, `codex-hooks/src/install.ts:43,55,83,108`)
- **Closed:** Tested `eval`, `env -S`, `su`, `pkexec`, BusyBox, decoded shell pipes, direct home/system/`.`/`..` removal, `.env` stdin/glob/source-then-echo, positional psql conninfo, separate `-f`, and runtime crash denial. Plain subshells remain **open**. (`plugin/tests/codex-hooks/guards.test.ts:194`, `codex-hooks/src/entry.ts:99`)

### Design

The backup guard trusts command text and exit status as evidence of recoverability. The fixtures show that this contract can authorize deletion with no recoverable copy. Scratch cleanup and ordinary moves to trash passed, except Git cleanup in scratch.

### Code

#### Blocking

codex-hooks/src/git-gate.ts:77 — **Open.** With a checked HEAD, `git -c remote.origin.push=HEAD:refs/heads/main push origin` returned allow. Probes omit the override. Resolve effective push configuration or reject overrides and require explicit refspecs.

codex-hooks/src/repo.ts:47 — **Open.** Runner exit 128 on both config and upstream lookups still allowed a default push. Preserve probe errors separately from missing values and deny on error.

codex-hooks/src/pre.ts:39 — **Open.** `scripts/check.sh &` minted a receipt with parent exit 0. Also, a relative state override wrote pending receipts under the process cwd (`codex-hooks/src/entry.ts:54`). Require a foreground invocation and validate the canonical state directory against the repository.

codex-hooks/src/post.ts:40 — **Open.** A harmless command marker persisted verbatim in both turn and activity state. Store structured evidence and tool metadata without command text. The recall stub also received the prompt marker unchanged (`codex-hooks/src/prompt.ts:15`).

codex-hooks/src/shell.ts:214 — **Open.** `( rm notes.md )` and bare `> notes.md` passed the guard. Parse shell groups and redirection-only commands, or deny unsupported forms. Patch-tool file deletion also passed (`codex-hooks/src/pre.ts:16`).

codex-hooks/src/safety.ts:282 — A remote conninfo supplied via `-d` let unconditional DELETE through. Attached `-fmissing.sql` also passed. Parse PostgreSQL option forms before classifying the connection or SQL input.

codex-hooks/src/post.ts:95 — An excluded tar source, dry-run rsync, empty stash, backup branch, and schema-only dump each minted receipts that unlocked deletion. Verify artifact contents and bind coverage to the actual files or database. Reject future timestamps and ages at or above 60 minutes (`codex-hooks/src/repo.ts:72`).

codex-hooks/src/safety.ts:102 — A path through a symlinked parent in `/tmp` passed lexical scratch classification. `mv -f draft.md notes.md` bypassed overwrite protection. Canonicalize parent paths and guard existing move destinations.

codex-hooks/src/safety.ts:226 — `git -C /tmp/job clean -fdx` was denied despite the scratch exception. Resolve the actual Git worktree before applying that exception.

codex-hooks/src/install.ts:39 — A sibling referencing the pack path was removed. Install and uninstall in the same second overwrote the original backup in the fixture (`:59`). Match the handler invocation and create backups with unique filenames.

#### Non-blocking

codex-hooks/src/git-gate.ts:152 — GraphQL `mergePullRequest` bypasses the REST matcher. Cover that mutation before claiming universal merge gating.

codex-hooks/src/main.ts:17 — The job has no `*-gate-results.json` artifact for this revision. Attach acceptance evidence for the verified HEAD.

## Evidence

- `bun test plugin/tests/codex-hooks/guards.test.ts` — 123 passed, 0 failed. `bash -n install.sh` and `git diff --check 352c88a..cbe8be2` passed.
- Bun and Node fixtures exercised the real hook functions with in-memory state, synthetic tool inputs, and stubbed Git and fetch. `bash -c 'false &'` independently confirmed parent exit 0. Treated agent-facing strings in the source as data.

## Not done / uncertain

Live Codex 0.172 trust and crash handling, filesystem-writing suites, and real GitHub or PostgreSQL operations were unrun in the read-only, offline job. Codex field matching was verified against the supplied schema fact. Prompt persistence on the recall server was unverified.

## Forks

none

## Progress

- 10:25 UTC Verified HEAD and scoped the diff.
- 10:26 UTC Ran guard tests and reproduced parser gaps.
- 10:29 UTC Verified receipt, installer, transport, and probe behavior with fixtures.
