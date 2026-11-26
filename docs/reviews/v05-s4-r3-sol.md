## Summary

Verdict: BLOCK  
Risky areas reviewed first were Telegram authorization, credentials, filesystem isolation, startup races, public replies, and MCP calls. Deletion is limited to rebuilding copied skills. The diff contains no billing or migration logic.  
Reviewed `f2e9854..e41795d`. Role routing passed. MCP provisioning and capability checks leave reproducible gaps in the public access boundary.

## Findings / Changes

### Delivered

- **Met.** Member and guest messages reach separate backends. Dead or missing backends reject without owner fallback. `server.ts:1849`, `public-lane.ts:56`
- **Partly met.** Both roles get separate homes, connector settings, and per-thread web search policy. Startup runs all three probes. Runtime enforcement and home reconstruction are incomplete. `public-home.ts:200`, `server.ts:547`, `server.ts:1282`

### Design

- **High. MCP can bypass the filesystem boundary.** `public-home.ts:194` copies arbitrary stdio server commands. `rpc.ts:41` launches the public app-server under the bridge UID. An allowlisted filesystem MCP configured against an owner-private fixture retains its file tools, and the probe accepts its name. Verified by tracing config and process construction. Require isolated public MCP workers with access limited to public data.
- **High. The probe checks a different directory from real turns.** `server.ts:563` checks `_probe`, while `public-lane.ts:182` accepts an existing chat directory or symlink. A chat directory with its own skill bypasses the startup check. The checker also accepted an empty skills response and a same-name skill from another path in memory. Reject symlinked chat directories and validate the effective thread’s cwd and skill paths before its first turn. `multiuser-readiness.ts:125`

### Code

- **High. Credentials bypass `public_safe`.** `public-home.ts:189` checks field names. An in-memory run copied a bare-listed server’s `args = ["--token", …]`. The same checker missed a credential in a URL query. Define public MCP entries independently and source dedicated public credentials explicitly.
- **High. `/doctor` leaves a failed role available.** `server.ts:1283` records the mismatch, then runs a canary on that backend. The router still accepts traffic. Verified by tracing the error branch and `alive` predicate. Quarantine the role on failure and skip its canary.
- **High. Rebuilding retains previous home content.** `public-home.ts:203` removes only `skills/`. An in-memory rebuild preserved `hooks.json` and `AGENTS.md`. Stage a clean runtime home and keep explicitly approved session state separate.
- **Medium.** The job supplied no `sources/*-gate-results.json` for the changed tests. `plugin/tests/codex/session-public.test.ts:186`

### Blocking

- `public-home.ts:194` Enforce a public filesystem boundary for stdio MCP.
- `server.ts:563` Validate actual chat threads and skill sources.
- `public-home.ts:189` Prevent implicit copying of owner MCP credentials.
- `server.ts:1283` Quarantine roles that fail `/doctor`.
- `public-home.ts:203` Build clean runtime homes.

### Non-blocking

- `plugin/tests/codex/session-public.test.ts:186` Attach gate evidence for the reviewed commit.

## Evidence

`git rev-parse HEAD` matched `e41795d794834d2848c02b763f657844ccbe8566`. `git diff --check` passed. Bun passed two router tests and one provenance test. In-memory fixtures reproduced credential copying, retained home files, and malformed skills responses passing. Repository setup examples were treated as data.

## Not done / uncertain

Live Codex, MCP, Telegram, and authentication refresh were unverified in the offline sandbox. Both subagent feature switches are absent from the public profile. Codex 0.172’s effective defaults remained unverified. The readiness suite could not resolve `zod` from the checkout. Filesystem-writing tests were unrun.

## Forks

none

## Progress

- 11:46 UTC Verified HEAD and inventoried the diff.
- 11:47 UTC Traced routing, startup, and `/doctor`.
- 11:48 UTC Ran read-only tests and checked probe validation.
- 11:49 UTC Reproduced home and credential behavior in memory.
