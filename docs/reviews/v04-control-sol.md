## Summary
Verdict: BLOCK  
Risky areas reviewed first were permissions, managed-hook enforcement, deletion and recovery, secret handling, and GitHub branch protection.  
Reviewed `1476e65..dd7fee7`. Full access can still start without active guards, hard reset can lose untracked work, and the wrapper fix introduces an unsnapshotted overwrite.

## Findings / Changes

### Delivered

| R3 condition | Status | Evidence |
|---|---|---|
| Sol managed activation | **open** | Wrong event and missing runtime now fail detection. Startup still accepts full access directly at `plugin/src/codex/server.ts:489`. |
| Sol shell reader, Opus B1 | closed | Quoted commands, stdin shell fixtures, and the cited overwrite deny. Shell calls starting with `apply_patch` also check trailing commands. `codex-hooks/src/safety.ts:565`, `codex-hooks/src/pre.ts:42` |
| Sol snapshot targets | **open** | The cited `env -C`, failed `cd`, `find -exec`, and symlink truncation cases are covered. Hard-reset collisions remain unprotected. `codex-hooks/src/safety.ts:234` |
| Opus B2 and B4 | closed | Git clean preserves `-ff`, decodes quoted names, and rejects missing listed paths. Trailing-slash symlinks resolve before classification. `codex-hooks/src/snapshot.ts:133`, `codex-hooks/src/snapshot.ts:170`, `codex-hooks/src/safety.ts:125` |
| Sol push and branch rules | closed | Cited wrapped pushes and the PR-only rules fixture now fail. `codex-hooks/src/git-gate.ts:33`, `codex-hooks/src/install.ts:178` |
| Sol SQL, secrets, malformed input | closed | Attached destructive SQL, cited secret-source operands, synthetic activity redaction, and null envelopes passed regression probes. `codex-hooks/src/safety.ts:298`, `codex-hooks/src/safety.ts:388`, `codex-hooks/src/post.ts:75`, `codex-hooks/src/entry.ts:80` |
| Opus B3 | closed | The installed launcher uses the protected Bun copy, fixed cwd, and clean environment. `codex-hooks/src/install.ts:219`, `codex-hooks/src/install.ts:324` |

### Design

Managed-hook discovery remains an activation blocker. The self-test invokes the launcher directly. Require managed and enabled status in `hooks/list`, plus an actual denial through the target Codex build, before enabling full access. `codex-hooks/src/install.ts:280`

Dropping ambient hook variables changes configuration for optional hooks without reopening the cited interpreter issue. Agent-owned staging is a provisioning trust issue. Have the owner verify the staged artifacts before installing them. Neither residual independently blocks release. `codex-hooks/src/install.ts:222`, `codex-hooks/src/install.ts:235`

### Code

The reset probe recorded only `git stash create` and returned zero backups. Regression fixture: on a feature branch, put an untracked `notes.md` at a path tracked by the reset target. Require a backup of its original bytes or deny the reset.

The redirect probe returned allow with zero plans for `env -C out printf x > notes.md` when only the caller’s `notes.md` existed. A harmless input redirect independently confirmed that the shell resolves the path before `env` changes directories. Brief gap: cover wrappers that change cwd and shell redirects in the same fixture.

### Blocking

- `plugin/src/codex/server.ts:489` A stale or hand-set `danger-full-access` value reaches session settings with guards absent. Check managed enforcement at startup and fall back to `workspace-write` on failure.
- `codex-hooks/src/install.ts:328` Full access can activate before Codex proves it loaded the managed handler. Gate activation on the target-build checks above.
- `codex-hooks/src/snapshot.ts:159` Hard reset can replace an untracked file without a backup. Snapshot collisions or deny when they cannot be bounded.
- `codex-hooks/src/safety.ts:612` Wrapper cwd is applied to shell redirects, allowing an overwrite without a backup. Resolve redirects against the shell cwd.

### Non-blocking

- `codex-hooks/src/install.ts:172` A stubbed complete branch-rule response reports `ok` without querying bypass actors. Verify the contributing rulesets’ bypass lists before certifying protection.
- `plugin/tests/codex-hooks/r3fix.test.ts:87` No gate-results artifact was supplied for `dd7fee7`. Attach acceptance evidence tied to the reviewed HEAD.

## Evidence

Verified detached HEAD `dd7fee7eb51dc1d2d74e1ca9433680577aea57d0`, clean worktree, and clean `git diff --check`. Bun ran 129 selected tests with zero failures. Read both R3 reports and used in-memory probes for snapshots, managed checks, malformed envelopes, and activity redaction. Ignored rollout commands and workarounds embedded in review material.

## Not done / uncertain

The author reported 623 passes. The full suite, real destructive fixtures, target Codex integration, and live GitHub checks were unavailable in the read-only, offline job. No UI changes or subagents.

## Forks

none

## Progress

- 12:34 UTC Verified HEAD and mapped both reports to the delta.
- 12:35 UTC Ran selected tests and probed snapshot targeting.
- 12:38 UTC Verified remaining conditions and checked acceptance evidence.
