# Role-home publish primitive (final, Fable architecture pass after Sol BLOCK 2)

Orchestrator decisions: implement items 1-4 exactly; power-loss gap CLOSED: fsync every imported session file and its directories before publishing complete.json (data safety over start time); ecab8d0 never ran on a host, so no version-less fallback.

## Summary
Read-only architecture pass on `ecab8d0` for the two failures of Sol's second BLOCK; no code changed, no commits.
Both close with one publish primitive (random temp, fsync, `link`, unlink temp) plus a strict marker reader that stops gc on any damaged marker.
`linkSync` never replaces: checked here on Linux under Bun 1.3.9 and Node 22; macOS was not run.
The hook proof must enable the role before the cache write; a cache failure is a separate /doctor line, never a quarantine.

## Findings / Changes
**1. Publish primitive** – new `plugin/src/codex/public-publish.ts`, `publishExclusive(dir, name, bytes, check, fault?)`:
- Create `.publish-<16 hex>.tmp` in the same directory with `O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW`, mode 0600; write, `fsyncSync`, keep the `fstat` identity, close.
- `check()`, then `linkSync(temp, final)`: `EEXIST` on a file, a live link or a dangling link.
- `lstat(final)` must equal the temp identity with `nlink === 2`; this also covers macOS, where `link()` may follow a symlinked source.
- `unlinkSync(temp)` only after `lstat(temp)` still matches that identity, then open the directory and `fsyncSync` it.
- This is the only `unlinkSync` in the build path. The A5 guard (`plugin/tests/codex/public-gc.test.ts:284`) keeps its three files and gains "`public-publish.ts` has exactly one `unlinkSync`, no `renameSync`".
- Any error before `link`: the final name never appears and the temp stays for gc. Startup deletes nothing else.
- Final already exists:
  - `complete.json`: cannot happen in a directory this start created, so throw and leave the generation unpublished.
  - Proof: re-read it; valid for this hash means success, otherwise a cache problem (item 3). Never overwritten.
- Crash between `link` and `unlink` leaves the final with `nlink 2`. Readers keep requiring `nlink 1`, so it reads as unpublished or unproven. Gc needs two small rules to heal it:
  - a `.publish-*.tmp` name is collectable as a regular own file with `nlink <= 2`;
  - inside a candidate generation a file is safe when all its links are siblings in the same directory.
- A filesystem without hard links (FAT, some network mounts) fails the publish, so multi-user mode refuses to start with a clear message.

**2. Gc stop conditions** – replaces `retryList` (`public-generations.ts:47-60`, any error returns `[]`) and `published()` (`:76-82`, existence only):
- Marker becomes `{version: 1, id, retry}`. Each generation is one of three states:
  - **unpublished**: `lstat` of `complete.json` is `ENOENT`. Collectable, since the final name can no longer exist half-written.
  - **published**: regular, own uid, `nlink 1`, opened `O_NOFOLLOW`, parses, `version === 1`, `id` equals the directory name, `retry` is an array of `legacy` or generation ids other than itself.
  - **damaged**: everything else – `lstat` or read error, link, foreign uid, `nlink != 1`, malformed JSON, wrong id, unknown or missing version, bad `retry` shape or token.
- Stop gc when any generation is damaged (newest or not), or when a `retry` id of the newest published one is missing or not published.
- On stop, in both collections of that start: no generation directory is removed, /doctor names each damaged path, startup continues.
- `auth.json` is still retired in every generation except the running one. It is a login copy, never history, so secrets stay bounded.
- A damaged generation is also an import source, in id order, copy-only. Otherwise its chats vanish for users while still sitting on disk.
- Sol's Critical case then goes: B has no `complete.json`, so B is unpublished, A stays the source and is kept, B is collected.

**3. Hook proof** (`public-backends.ts:60-64`, `:93-96`, `:122-127`):
- Split `proveHook()` into `enable()` (sets `proven = true`) and `cacheProof()`.
- `provePublicHooks` calls `enable()` right after a live pass, then tries the cache. A failure goes to a separate `cacheProblems` list.
- No quarantine on cache failure. /doctor shows "проверка прошла, но не сохранена; повторится при следующем запуске" with the path.
- `cacheProof` uses `publishExclusive`, so our own crash can no longer leave a partial final.
- An invalid file at the current proof name (older-build partial, corruption, `nlink 2`) is ignored by `cachedProof` and added to gc's `proofs` list by `planPublicGc`, together with stray `.publish-*.tmp` in the root.
- The post-start gc is synchronous (`server.ts:1078`) and the proving runs later (`server.ts:3538`), so the same start removes the bad file and then saves a good one under the same name.
- Add `version: 1` to the proof.

**4. Regression tests** (red first on `ecab8d0`; `fault(step, tempPath)` is the seam, a "partial write" truncates the temp to `{` and throws `ENOSPC`):
- R1 Sol's Critical: sole rollout in A unreadable, B's publish faulted after `{`, restart plus both gcs. A and its rollout survive, B has no `complete.json` and is collected, the new marker's `retry` names A.
- R2 Fault at each step (`open`, `write`, `fsync`, `link`, `unlink`, `dirsync`): the final is absent or complete and valid, never partial; restart succeeds; A survives until a generation that imported it is published.
- R3 Fault at `unlink` (final has `nlink 2`): generation unpublished, A kept, next gc removes it whole with no quarantine.
- R4 Table of damaged markers (`{`, empty, `[]`, wrong id, `version: 2`, no version, `retry: "x"`, unknown retry token, symlink, hard link, mode 000): gc removes zero generations, /doctor lists the path, `auth.json` retired, start succeeds.
- R5 `retry` names a missing generation: gc stops for that start.
- R6 Pre-existing file, live link or dangling link at the final name: `EEXIST`, target content untouched.
- R7 Proof publish faulted after a partial write: role alive in this run; same-hash restart is not quarantined, proves live and saves the proof.
- R8 Hand-planted `{` at the current proof name: start 1 enables the role and gc removes the file before the proving; start 2 uses the cache with no live proof.
- R9 Proof directory read-only: role enabled, `cacheProblems` has one entry, `problems` is empty.
- R10 Live proof fails: still quarantined (guard on the old behaviour).
- R11 Static guard as in item 1; gc collects a stale `.publish-*.tmp`.

**5. Same pattern elsewhere in `plugin/src/codex/public-*.ts`:**
- `public-generations.ts:316` and `public-backends.ts:63`: the two defects, fixed by items 1–3.
- `public-generations.ts:47-60`: the fail-open reader. This is the real root of the Critical; the write only exposed it.
- `public-generations.ts:222` (history import, `wx`): a partial copy is possible, but the error propagates, the start fails and the generation stays unpublished. Safe once item 1 lands. It has no fsync (see below).
- `public-home.ts:569` (`config.toml`, `wx`) and `:415` (`COPYFILE_EXCL`): same reasoning. Nothing reads them across restarts, so no change.
- `public-lane.ts:312-315`: temp `wx` then `renameSync`. Replace is intended for this mutable state file and the final is never partial. It leaks a `.tmp` on crash; not this pattern.
- `public-gc.ts`: no writes.

