## Summary

Replace in-place cleanup with a fresh `CODEX_HOME` for each role on every bridge start. Import only thread history. Keep the previous home intact, including after a failed build.  
This makes the deletion guarantee independent of path validation. Even if a directory changes identity after preflight, the rebuild has no operation that can delete an existing entry. The cost is retained disk space and additional copies of `auth.json`.

## Findings / Changes

**Verified.** At `4122c1d`, `clearRoleHome` resolves the parent, enumerates names, then calls recursive `rmSync` by pathname. At `0b2eb02`, the additional comparisons cover configured and resolved spellings, but the deletion still performs a fresh pathname lookup. The new tests cover a link that *is itself* the configured `HOME` or `CODEX_HOME`. An ordinary link pointing **to** either home is a different fixture. Unlinking that ordinary link loses the link even when its destination survives. [Base cleanup](./plugin/src/codex/public-home.ts#L285) · `0b2eb02:plugin/src/codex/public-home.ts:294–312` · `0b2eb02:plugin/tests/codex/public-home.test.ts:377–412`

**Proposed slices**

1. **Introduce a create-only filesystem helper.** Add `plugin/scripts/public-home-generation.py`, invoked through `plugin/src/codex/public-home-generation.ts`. Its contract is `buildPublicGeneration(input): Record<PublicRole, PreparedHome>`. Under the bridge state lock, open a trusted physical state root and walk each component by directory descriptor with `O_DIRECTORY | O_NOFOLLOW`. Require a private bridge-owned generation parent. Create `codex-public/generations/<id>/{member,guest}` exclusively. Create destination files with `O_CREAT | O_EXCL | O_NOFOLLOW`, set modes through open descriptors, and reject collisions. Give the helper no unlink, recursive removal, replacement rename, or truncate operation, including on rollback. Python 3 supplies the descriptor-relative operations missing from the tested Bun/Node filesystem API. Check capabilities at startup on Linux and macOS and fail closed if unavailable.
2. **Preserve restart behavior.** In `public-home.ts`, keep policy validation, hook generation, hashing and owner-overlap checks. Replace `clearRoleHome` and destination-side path writes in `preparePublicHome`. Preflight both source homes first. Refuse symlinks outside `sessions/`, including a linked `sessions` root or `bridge-thread.json`. Import real directories and regular history files by descriptor, refusing linked or special history entries. Copy only `sessions/` and `bridge-thread.json`. Generate skills, config and login afresh. The old layout is the first migration source. Unknown instructions and hooks stay in the inactive home. [Retention contract](./plugin/src/codex/public-home.ts#L195) · [Current build and writes](./plugin/src/codex/public-home.ts#L549)
3. **Publish both roles together.** In `server.ts`, move generation preparation behind `tokenLock.acquire`. Select the last completed generation using a bridge-owned, monotonically numbered completion record created exclusively after both homes are durable. Ignore incomplete generations on retry. Pass both prepared homes to `startPublicBackends` before launching either backend. Existing session construction already uses `prepared.home` for thread state and environment. No access-router changes are needed. [Startup lock](./plugin/src/codex/server.ts#L232) · [Backend startup](./plugin/src/codex/public-backends.ts#L67) · [Session construction](./plugin/src/codex/server.ts#L1036)

**Acceptance tests.** Add these to `plugin/tests/codex/public-home.test.ts`. The first three have a red oracle on both revisions by inspection.

| Case | Required observation | Current behavior |
|---|---|---|
| Ordinary link, parameterized over `HOME` and `CODEX_HOME` | Configure the real owner directory. Put an independently named link to it in guest. Startup refuses before touching member. Link text and owner sentinel both survive. | Preflight accepts the tree. Cleanup removes the link. |
| Aliased parent | Use a symlink in the configured state path **above** the real `codex-public` directory. Both role leaves are ordinary directories. Require refusal and intact stale entries. | Both sides of the root comparison resolve through the same alias, so preflight accepts it. |
| Check/use race | Use a deterministic filesystem double that changes the recorded parent identity after enumeration and records destructive requests without executing them. Require zero such requests, including on failure, and an intact prior generation. | `clearRoleHome` requests recursive pathname removal. No timing loop or real owner directory is needed. |

Also test legacy migration and actual thread resume, stale hook exclusion from the **active** home, interruption between role builds, disk-full retry, and Linux/macOS capability checks. Update the existing stale-file test to inspect the returned active home. [Existing restart test](./plugin/tests/codex/public-home.test.ts#L260)

## Evidence

- `git rev-parse HEAD` returned `4122c1d33219a3ebd08d985c573f926da3d8d3cc`. `git show 0b2eb02` opened the reviewed patch and tests. `git diff --stat 4122c1d` returned no changes.
- Direct runtime inspection found `openSync` on Node `22.23.4` and Bun `1.3.9`. Neither `node:fs` implementation exported `openat`, `mkdirat` or `unlinkat`. Linux Python `3.12.3` reported descriptor-relative `open`, `mkdir` and `stat`, descriptor-based `listdir`, and both required open flags.
- Instruction-like strings in the repository’s parser tests were treated as fixture data. [Fixture](./plugin/tests/codex/public-home.test.ts#L196)

## Not done / uncertain

The Sol and Astra job directories were outside the permitted read roots. I used the supplied summaries. No implementation, tests or macOS runtime checks were run. The red outcomes above are predictions from source inspection.

Retired generations retain history and login copies. Disk exhaustion must refuse startup while preserving the last complete generation. Automatic garbage collection would require its own containment design. A hostile process with the bridge UID can also alter an active home after handoff to Codex. This design removes deletion authority from rebuild; active-home integrity still depends on a trusted state parent and writer isolation. macOS testing should include a physical state root and a configured path through a system alias.

## Forks

Fresh generations / recursive descriptor-based cleanup / an open directory can be renamed outside the tree while its descriptor remains usable.  
Create-only publication / manifest deletion / a recorded name can later identify a different object.  
Python descriptor helper / native binary per platform / the helper supplies the missing filesystem operations without a compiled distribution matrix.

## Progress

- 22:33 UTC Opened the reviewed commit and tests, verified the base, and checked for local review reports.
- 22:34 UTC Traced cleanup, startup locking, backend preparation and thread persistence.
- 22:34 UTC Checked local runtime APIs and the worktree diff, then specified migration, failure handling and acceptance tests.
