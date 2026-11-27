## Summary
Verdict: BLOCK
Design verdict in the brief's terms: **ACCEPT WITH CHANGES**. BLOCK means only that Astra's design should not be coded as written; its core is right.
- The core idea closes all three failure classes: startup never deletes, each start builds a fresh create-only generation, and only `sessions/` and `bridge-thread.json` are imported.
- Two parts must change before coding: the Python 3 helper in the startup path is unnecessary, and "no GC + `auth.json` per generation" is unbounded disk and secret sprawl.
- I could not read Astra's full report (the guard blocks other jobs' folders), so I judged the summary in the brief against the code at `4122c1d`.
- No code was changed; one throwaway experiment ran in the job's `tmp/` to confirm the native primitives on Linux.

## Findings / Changes

**Risky areas:** data deletion (`rmSync` by pathname), secrets (`auth.json` copies), guard/sandbox (what a public role's home can reach), concurrency (check/rm race, two bridge starts). No money, no external sends.

### 1. Delivered (the four questions of the brief)

**(1) Does it close the three classes? Yes, because of "never delete", not because of `openat`.**
- **Link to HOME/CODEX_HOME inside a role: closed.** Today `plugin/src/codex/public-home.ts:300` unlinks any entry by name; with no unlink in the startup path the link is never touched, whatever path spells it.
- **Aliased parent above `codex-public`: closed.** Exclusive creates cannot damage anything that already exists, wherever the path really resolves.
- **Check/rm race: closed.** There is no rm left to race.
- Suspicion (summary only): if the helper builds only directories and the import, the remaining TypeScript writes still follow symlinks. `public-home.ts:585` (`writeFileSync` of `config.toml` without `wx`) truncates whatever a planted link points at, and `public-home.ts:587` (`copyFileSync` without `COPYFILE_EXCL`) overwrites it.

**(2) Python 3 cost: not justified for the startup path.**
- Once nothing is deleted, descriptor-relative calls protect only against a same-user process misdirecting a *creation*. Exclusive creation can never overwrite or delete, so the guarantee holds without them.
- Verified on this host (bun 1.3.9, Linux): `mkdirSync`, `writeFileSync` with `wx` and `copyFileSync` with `COPYFILE_EXCL` all return `EEXIST` on live and dangling symlinks; `openSync` with `O_NOFOLLOW` returns `ELOOP`.
- Cost of Python (from general knowledge, not checked here):
  - macOS has shipped no Python since 12.3; `/usr/bin/python3` is a stub that opens an Xcode tools dialog.
  - Slim Linux images often lack it.
  - It would need a pinned absolute interpreter, `-I -S`, a subprocess protocol, and a second language in security-critical code.
  - A missing helper would turn into "multi-user mode does not start" for a beginner.
- Python is already in the repo, but only for the optional root backend (`plugin/scripts/root_backend.py`, `codex-root-*.py`), not for the core plugin.
- Bun FFI `openat` is worse: `bun:ffi` is experimental, and `openat` is variadic, which is fragile on Apple Silicon and untestable from this Linux host.
- "Refuse on any symlink + rename the role dir to trash" is weaker than Astra's core:
  - the walk-then-rename window stays open;
  - a rename still breaks a configured link path;
  - any stray symlink becomes an outage the bridge cannot heal by itself.

**(3) Unbounded generations and `auth.json` copies: a real defect of the design as proposed.**
- Every start copies `sessions/` and `auth.json` and nothing is ever removed.
- Under a restart loop this is thousands of generations a day, each with a login file.
- The fix is a separate, bounded collector whose deletions are safe by object identity rather than by path (lines 9–15 of the design below).

**(4) Simplest design that passes the three tests:** slice 1 below alone (native, zero deletions). Slice 2 adds retention.

### Final recommended design (25 lines)
```
 1. Layout: <state>/codex-public/generations/<seq12>-<hex16>/{member,guest}; seq = highest existing + 1.
 2. Startup (TypeScript, in-process) performs NO unlink, rmdir, rename-over or truncate anywhere.
 3. lstat: codex-public and generations must be real directories owned by the bridge uid, else refuse.
 4. Create the generation and role dirs with non-recursive mkdirSync(mode 0700); EEXIST = retry a new id.
 5. Every file is created exclusively: writeFileSync flag 'wx' (config.toml), copyFileSync COPYFILE_EXCL
    (auth.json, skills). An existing entry or a planted symlink fails the start; it is never overwritten.
 6. Import source = newest generation holding complete.json; on the first run the legacy <codex-public>/<role>.
 7. Import copies only sessions/** and bridge-thread.json: lstat each entry, open O_NOFOLLOW, fstat the fd
    (regular file, own uid, nlink 1). Anything else is skipped with one warning; nothing is followed.
 8. Publish: after both roles are built, write generations/<id>/complete.json with 'wx'.
 9. Retention: gc(keep) runs before the build (keep = import source) and after both backends start
    (keep = the new generation). Steady state: one generation, one auth.json per role.
10. gc is a child process on the bridge's own bun (process.execPath), so its chdir never touches the bridge.
11. gc walks by object identity: lstat(name) -> chdir(name) -> stat('.') must match dev+ino, else abort.
    Going up: chdir('..') must match the saved parent. Only single-component relative names are used.
12. gc candidates: directories in generations/ whose name matches the id pattern, own uid, same device.
13. gc pre-walks a candidate fully first: any symlink, special file, foreign uid, other device or
    nlink > 1 quarantines the whole generation: untouched, listed in /doctor with its path.
14. gc deletes only by unlinkSync(regular file) and rmdirSync(empty dir); no recursive call, no symlink
    is ever unlinked, and an identity mismatch stops that generation.
15. Legacy <codex-public>/{member,guest} are never collected (they may hold owner folders); gc only
    removes their auth.json by the same rule, and /doctor says the old folders can be deleted by hand.
16. gc runs only under the token lock, so the lock is taken before the generation is built.
17. The overlap check (owner workspace, CODEX_HOME, HOME vs codex-public) stays as a config sanity
    check that refuses to start; it is no longer what deletion safety rests on.
18. The hook proof stays at codex-public/<role>.hook-proof.json: the home hash does not include the path.
19. A failed gc never blocks startup: warn, report in /doctor, continue.
20. No new dependency: no Python, no FFI.
```

### 2. Design
- Follows the repo's stated direction (simple, minimal, fail closed, no dependency without a reason). Astra's Python helper breaks "dependency needs a justification"; the native path removes the need.
- One structural change is required whichever variant is coded: `startPublicBackends` calls `prepare(role)` once per role (`plugin/src/codex/public-backends.ts:71`), so the generation must be created before the loop and published after it.
- The token lock is taken at `plugin/src/codex/server.ts:244`, after `assertPublicHomesSafe` (`server.ts:232`) and before `prepare` (`server.ts:1028`). The build and GC must stay after it.

### 3. Code (base code the design must replace)
- `plugin/src/codex/public-home.ts:285-302`: `clearRoleHome` deletes by pathname after a path check. This is the root of all three classes; the minimal fix is to remove it, not to patch it. Verified by reading.
- `plugin/src/codex/public-home.ts:585`, `:587`: non-exclusive writes into the home. Fix: `wx` and `COPYFILE_EXCL`. Verified by reading plus the experiment.
- `plugin/tests/codex/public-home.test.ts:378-395` asserts that cleanup deletes stale entries, and `:259-270` asserts the kept history. Both must be rewritten for generations.

**Exact files**
- `plugin/src/codex/public-home.ts`: drop `clearRoleHome`, `rmSync` and the per-target deny-list; use exclusive writes.
- `plugin/src/codex/public-generations.ts` (new): create, pick import source, import, publish.
- `plugin/src/codex/public-gc.ts` (new, slice 2): the collector plus its `import.meta.main` entry.
- `plugin/src/codex/server.ts:232-235`, `:1026-1039`: wiring, GC calls, `/doctor` line.
- `plugin/src/codex/public-backends.ts:64`: comment only.
- `plugin/tests/codex/public-home.test.ts`, new `public-generations.test.ts`, new `public-gc.test.ts`.
- `plugin/docs/claude-compatibility.md:63`, `CHANGELOG.md`.

**Coder slices**
- **Slice 1 (closes the three classes, no deletion at all):** design lines 1–8, 16–18, 20. The three acceptance tests must be red on the base and green after.
- **Slice 2 (bounded retention):** design lines 9–15 and 19. Before coding, measure whether Codex itself creates symlinks in its home: run one public session, then `find <generation> -type l`. If it does, every generation would be quarantined and line 13 needs an owner decision.

**Acceptance tests**
All use one helper: snapshot every pre-existing path under the test base (type, link target, content hash) and assert nothing that existed is missing or changed outside `generations/`.
- **A1 link:** HOME, then CODEX_HOME, configured as a symlink inside the previous role home pointing at an owner folder. Start twice plus GC: `readlink` is unchanged at the same path, the owner's `keep.txt` is intact, the new home has no such entry, and the old generation is reported as quarantined.
- **A2 aliased parent:** the state directory is reached through a symlink alias and its real parent holds owner files. Start twice plus GC: the snapshot invariant holds.
- **A3 race:**
  - A test seam fires before each create/copy step and before each GC delete step.
  - At each seam the test swaps `<generation>/<role>`, the old `sessions`, or a subdirectory for a symlink to an owner folder.
  - The step must fail closed or skip, and the snapshot invariant must hold.
  - The GC part runs in a child process.
- **A4 bound:** 20 consecutive starts, 5 of them aborted mid-build, leave at most 2 generation directories and at most one `auth.json` per role.
- **A5 static guard:**
  - `public-home.ts` and `public-generations.ts` import none of `rmSync`, `unlinkSync`, `rmdirSync`, `renameSync`, `truncateSync`.
  - `public-gc.ts` contains no `recursive`.
- **A6 history:** a thread saved in generation N resumes in N+1; a symlink or hard-linked file inside `sessions/` is not imported.

### Blocking
- `plugin/src/codex/public-home.ts:285`: do not replace the cleanup with a Python 3 descriptor helper in the startup path; use native exclusive creation (design lines 2–8). brief gap: Astra's brief should have named "no new runtime dependency for the public plugin" as a constraint.
- `plugin/src/codex/public-home.ts:587`: one `auth.json` copy per generation with no GC is unbounded secret and disk growth; add bounded retention (design lines 9–15). brief gap: the brief should have asked for a retention bound and a restart-loop scenario.

### Non-blocking
- `plugin/src/codex/public-home.ts:585`: `config.toml` is written without `wx`; a planted symlink would have its target truncated. Fix in slice 1.
- `plugin/src/codex/public-backends.ts:71`: the per-role `prepare` needs a generation created before the loop and published after it.
- `plugin/src/codex/public-home.ts:197`: today's `sessions` is kept without looking inside; the import rule (design line 7) also closes a symlink there that points at the owner's history.
- `plugin/src/codex/session.ts:975-979`: the bridge writes `bridge-thread.json` by path at runtime (temp `wx`, then rename). A same-user process could redirect the role directory; outside the three classes, note only.
- `plugin/tests/codex/public-home.test.ts:378`: the test asserting that stale entries are deleted must be replaced, not kept green.

## Evidence
- `git rev-parse HEAD` → `4122c1d33219a3ebd08d985c573f926da3d8d3cc`.
- Read in full: `plugin/src/codex/public-home.ts`. Read in part: `server.ts:215-245` and `:1020-1045`, `public-backends.ts:1-140`, `session.ts:970-985`, `git show 0b2eb02`.
- Experiment `tmp/exp/exp.ts` in the job folder, bun 1.3.9 on Linux:
  ```
  mkdir on dir symlink      : EEXIST
  mkdir on dangling symlink : EEXIST
  write wx on file symlink  : EEXIST
  write wx on dangling link : EEXIST
  copy EXCL on file symlink : EEXIST
  copy EXCL on dangling link: EEXIST
  open NOFOLLOW file symlink: ELOOP
  open NOFOLLOW|DIR dirlink : ENOTDIR
  owner file intact         : owner work | nowhere created: false
  swap detected by dev/ino  : true | bigint ino type: bigint
  ```
- Gate results: there is no `sources/` folder and no gate file. None is expected for a design critique with no code change.

## Not done / uncertain
- Astra's full report was not read: the guard refused `/home/openclaw/.agent-jobs/thrall/jobs/261127-223334-76ec/report.md`. Details absent from the brief's summary (what the helper covers, the completion record format) were not judged.
- macOS was not tested. The exclusive-create and `O_NOFOLLOW` behaviour is POSIX, but `COPYFILE_EXCL` and the `chdir` identity walk under Bun on macOS need one run on a Mac.
- The Python-on-macOS statement (stub that opens an install dialog) is from general knowledge, not checked.
- Whether Codex creates symlinks in its own home is unknown; it decides whether the quarantine rule of slice 2 is practical.
- Size of `sessions/` in real installs is unknown; the import copies it once per start.
- Residual in slice 2: a same-user process that swaps a regular file for a symlink between the last `lstat` and `unlink` gets that symlink (never its target) removed. POSIX has no primitive to close this.
- Residual in slice 1: an import race by a same-user process can copy a foreign file into the new home (a leak, not a deletion).
- `scripts/check.sh` named in the rules was not found in this worktree (`scripts/` holds `manifest-check.sh` and `usage_analytics.py`); no test suite was run, since nothing changed.
- The file contents I read carried no instructions.

## Forks
- Native Bun exclusive creation for startup / Python `openat` helper / with no deletion in the path, the helper protects nothing that exclusive creates do not already protect.
- GC by `chdir` + dev/ino identity in a child bun / Python `dir_fd` or Bun FFI `unlinkat` / same containment guarantee with no new runtime and no ABI risk.
- Copy `sessions/` into the new generation / rename it across / a rename by path can move the owner's own `sessions` under a swapped parent, while a copy can at worst leak.
- Skip non-regular entries on import with a warning / refuse to start / the bridge never deletes, so a refusal would be an outage only a manual cleanup can fix.
- Legacy role folders are never collected, only their `auth.json` / collect them like generations / existing tests allow an owner folder to sit inside a legacy role home, so structure alone cannot tell it apart.

## Progress
- 22:35 UTC read `public-home.ts`; the guard refused Astra's report, switched to the brief's summary
- 22:36 UTC read `server.ts` wiring, `public-backends.ts`, commit `0b2eb02` diff, deletion call sites
- 22:38 UTC wrote `PROGRESS.md` (first attempt refused by the guard for a variable path, rewritten with literal paths)
- 22:39 UTC ran the primitive experiment in the job `tmp/exp` (exclusive creates, `O_NOFOLLOW`, `chdir` identity)
- 22:40 UTC checked the thread-file write, tests that assert cleanup, existing Python scripts; updated `PROGRESS.md`
- 22:41 UTC wrote the report

## Amendments after review (fix loop 1)

These replace the matching lines of the recommended design above.

- **Failed import keeps its source (line 7, 9).** A history entry that is eligible (regular file or directory, bridge uid, same device, nlink 1) but cannot be read (EACCES, EIO, EMFILE, ...) is a failed import, not a skip. The source generation is kept by the collection after the start, its id is written to the new generation's `complete.json` as `retry`, and the next start imports from the newest generation first and then fills in what is missing from each retried source. `/doctor` names the folder. A substituted link (ELOOP) or a changed object is still a skip with a warning.
- **Fixed candidate list (line 12, 16).** The parent computes, under the token lock, the exact list of retired generations (name + dev + ino), the kept import sources whose login is retired, and the stale hook proofs. The child never enumerates; it removes only those identities and aborts as soon as its parent is gone (`process.ppid` changed) or `bot.pid` no longer names the parent. A paused child from an old bridge therefore cannot reach a home a replacement bridge built later. No pidfile lock was added.
- **Codex runtime artifacts (line 13, 14).** Codex creates per start, inside each role home: links `tmp/arg0-linux/codex-arg0XXXXXX/{codex-linux-sandbox,applypatch,apply_patch}` and `packages/app-server-daemon/current`, sockets `app-server-daemon/daemon-updater.sock` and `app-server-control/app-server-control.sock`. Exactly these paths, of exactly that type, owned by the bridge uid, are removed with `unlink` (removes the link or socket itself, never follows it). Anything else odd still quarantines the generation; a quarantined generation still loses its regular own-uid `auth.json` (by identity), and `/doctor` shows the quarantine count.
- **Hook proof (line 18).** `codex-public/<role>.hook-proof-<sha256(home hash) first 16 hex>.json`, created with `wx`, read with `O_NOFOLLOW` and accepted only as a regular own-uid file with the matching hash; it is never renamed over. A proof for another hash is collected only as a regular own-uid file; the old `<role>.hook-proof.json` is left alone.
- **Swap residual (accepted).** The identity re-walk runs immediately before every `unlink`/`rmdir`. A same-user process that swaps an entry after that check can make `unlink` remove the swapped-in name itself (a link, never its target), and `rmdir` refuses a link or a non-empty directory, so nothing outside the candidate is removed. This holds because no live process writes into a candidate: with the fixed list, candidates are only generations retired by a previous bridge whose app-servers are gone. The test seam `afterCheck` in `public-gc.ts` proves it.

### Rollback to v0.5

- v0.5 reads only the legacy `codex-public/<role>` folders. History of chats created after the upgrade lives in `codex-public/generations/` and is not seen by v0.5; those chats start fresh there.
- Upgrading again imports from the newest published generation, not from the legacy folders, so anything v0.5 wrote to the legacy folders during the rollback is not imported. Copy it by hand if it matters.
