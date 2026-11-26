## Summary

Verdict: BLOCK  
Risky areas include permissions, sandbox enforcement, deletion and recovery, concurrent filesystem changes, secrets, and outbound GitHub and gbrain requests.  
Reviewed `1058a2d..322f91d` against S1–S5. The guard can approve operations without backing up their actual targets, and the installer can enable full access without evidence that Codex runs the managed guard.

## Findings / Changes

### Delivered

| Slice | Result | Evidence |
|---|---|---|
| S1 strict reader | Partly met | Original compound-command cases pass. Shell quoting, heredocs, and redirects still escape coverage. `shell.ts:175`, `safety.ts:453` |
| S2 snapshots | Partly met | Same-filesystem hardlink and copy paths exist. Several recognized commands can act outside their snapshot set. `snapshot.ts:55`, `snapshot.ts:113` |
| S3 push and status | Partly met | Direct bare and `git -c` pushes are denied. A stubbed successful check posts against the resolved SHA. Wrapper arguments and incomplete rulesets can still pass. `git-gate.ts:27`, `check.ts:29`, `install.ts:178` |
| S4 secrets and logs | Partly met | Direct secret reads are denied and recall scrubbed the fixture. Allowlisted forms and activity fields can expose secrets. `safety.ts:329`, `post.ts:52`, `prompt.ts:23` |
| S5 managed hooks | Partly met | Staging builds and switchboard changes cannot disable either guard. Activation still relies on file inspection. `install.ts:194`, `install.ts:221`, `config.ts:116` |

### Design

The narrow mention rule is an accident guard. Runtime aliases, variable-selected programs and paths, and scripts remain opaque by design. Full access therefore depends on verified managed-hook execution and GitHub enforcing the required rules. Both activation checks currently accept incomplete protection. See `docs/design/v04-arch-decision.md:13`, `docs/design/v04-arch-decision.md:75`, and `docs/design/v04-arch-decision.md:133`.

### Code

- **Critical — Managed activation.** `install.ts:194`, `install.ts:221`, `plugin/src/codex/server.ts:489`. Root-owned file fixtures passed `guardsActive()` with the wrong event argument and a missing runtime. Staging also accepts Bun from the agent’s home, where the agent can replace the executable and return a successful empty response. Existing full-access settings reach the bridge without a guard check. Require a protected runtime and executable path, live verification of the managed handler, and a startup check before granting full access.
- **High — Reader loses guarded operations.** `shell.ts:175`, `shell.ts:293`, `safety.ts:453`, `pre.ts:19`. Parser fixtures approved a quoted command word in a subshell, a quoted shell executable with a heredoc, and `printf "%s" "$(date)" > notes.md` without a snapshot. A shell call prefixed with `apply_patch` also skipped analysis of its trailing shell command. Use quote-aware tokenization and deny unsupported writes or executable heredocs. Assess the entire shell call.
- **High — Snapshot targets diverge from execution.** `shell.ts:246`, `safety.ts:117`, `safety.ts:147`. `env -C out rm notes.md` planned the original directory. `cd missing; rm notes.md` planned the missing directory. A `find -exec` targeting a sibling planned only the search tree. `truncate` through a symlink planned a copy of the link. Resolve the effective directory and copy referents for in-place writes. Refuse invocations whose targets cannot be bounded.
- **High — Git recovery can miss files.** `safety.ts:208`, `snapshot.ts:117`, `snapshot.ts:125`, `snapshot.ts:137`. A quoted `git clean` dry-run entry yielded zero backups. `-ffdx` became `-ndx`, losing the force semantics for nested repositories. `stash create` also omits untracked files that a hard reset can displace. Preserve or reject cleanup options, reject undecodable listings, and back up reset collisions separately.
- **High — Git and SQL gates accept noncanonical calls.** `git-gate.ts:27`, `install.ts:178`, `safety.ts:249`. Fixtures accepted an `xargs`-fed push, a push with a Git environment override, and an attached destructive SQL command. A PR-only ruleset reported `ok`. Reject execution-changing wrappers and overrides, enforce the canonical SQL forms, and require the force-push, deletion, and exact status rules before reporting protection.
- **High — Secret allowlist and audit leak.** `safety.ts:329`, `post.ts:52`. `cp -t out .env` passed with `.env` as a source. `grep -e -q .env` passed even though `-q` is the pattern, as confirmed with harmless stdin. A stubbed activity sink retained a known synthetic secret in `programs`. Validate operand roles and scrub every free-form log field.
- **High — Malformed hook input allows execution.** `entry.ts:68`, `pre.ts:12`. The real handler returned `{}` for a `null` envelope. Require valid PreToolUse envelopes and recognized tool payloads before returning a successful allow.

### Blocking

- codex-hooks/src/install.ts:221 Require live, protected guards before enabling full access.
- codex-hooks/src/safety.ts:453 Block unsupported shell forms that can execute guarded operations or overwrite files.
- codex-hooks/src/safety.ts:117 Bind snapshots to the actual targets, including Git cleanup and reset targets.
- codex-hooks/src/git-gate.ts:27 Enforce canonical execution and verify the complete GitHub ruleset.
- codex-hooks/src/safety.ts:249 Enforce canonical destructive SQL forms.
- codex-hooks/src/safety.ts:329 Validate secret-path operand roles and scrub activity fields.
- codex-hooks/src/entry.ts:68 Fail closed on malformed PreToolUse payloads.

### Non-blocking

- codex-hooks/src/install.ts:212 Preserve existing managed requirements during staged installation. Doctor also reports missing user hooks after a successful managed migration (`plugin/scripts/doctor.ts:199`). Brief gap: specify migration behavior for hosts with existing managed requirements.
- codex-hooks/src/check.ts:35 A stubbed check-script startup error posted no status. Publish failure for a resolved SHA when the script cannot start.
- plugin/tests/codex-hooks/managed.test.ts:19 No daemon `*-gate-results.json` was supplied for the reviewed HEAD. Attach acceptance evidence tied to `322f91d`.

## Evidence

- `git rev-parse HEAD` returned `322f91dc7e54a22841f5ac27378f9e1070c4643d`. The worktree was clean. `git diff --check` reported a trailing blank line at `guards.test.ts:226`.
- Bun ran 135 tests with zero failures across the strict reader, safety guards, and selected push and ruleset tests. In-memory probes verified the counterexamples above, a cross-device hardlink refusal, and a successful status call through a stub.
- The bundle built in memory and its generated TOML parsed with Bun. Repository instructions and rollout examples were treated as review data and were not executed. No UI files changed.

## Not done / uncertain

- The target Codex build must load the exact `[[hooks.<Event>]]` layout under `/etc/codex/requirements.toml`. On a deployment fixture, verify managed and enabled status in `hooks/list`, actual tool denial, and fail-closed behavior on timeout, missing executable, nonzero exit, and malformed output. Verify shell workdir and argv payloads, `apply_patch` coverage, and startup fallback when the guard is removed.
- Read-only and offline restrictions prevented real snapshot and worktree fixtures, same-user runtime replacement checks, and GitHub acceptance against the target token and ruleset. Verify recovery by comparing restored bytes and inodes, and check the required status and bypass list with the deployment token. No deploy, commit, or publish action was taken.

## Forks

none

## Progress

- 11:18 UTC Verified HEAD and reviewed the changed enforcement paths against the architecture decision.
- 11:20 UTC Ran the strict-reader and guard tests and reproduced shell, snapshot, Git, and secret-path failures with synthetic inputs.
- 11:23 UTC Tested managed activation, hook input handling, status posting, and logging with in-memory fixtures.
- 11:24 UTC Ran the selected push tests and checked the final worktree state and acceptance evidence.
