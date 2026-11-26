## Summary
Verdict: BLOCK

I reviewed f2e9854..e41795d (commits df54f18 and e41795d) as an R3 check of the access boundary for members and guests, and ran a mutation check on the guards. The core design is sound and well tested: one app-server per role, an allowlisted CODEX_HOME, an env allowlist with HOME and CODEX_HOME moved to the public home, no fallback to the owner's app-server, and a probe that fails closed. The tests are green (440/440) and tsc is clean. The block is one design regression: public threads no longer have the PreToolUse permission hook. The design spec requires that hook as the second layer, and the docs still say it is active. Of 22 mutations, 17 turned a test red and 5 survived (4 of them are test gaps for correct code, 1 is a no-op mutation).

## Findings / Changes

**Risky areas (reviewed first):** the auth/permission boundary for non-owner users; secrets (copying auth.json, MCP credentials, env); the guard (startup probe, feature flags, the hook); dependency failure (a dead public app-server); startup rollback. No money, migrations or external sends.

### 1. Delivered
- **Own app-server and CODEX_HOME per public role, rebuilt from public-access.toml.** Met: `plugin/src/codex/server.ts:562-583`, `plugin/src/codex/public-home.ts:281-351`.
- **Probe at startup and /doctor: skills/list non-system, app/list empty, mcpServerStatus/list exactly the allowlist, fail closed.** Met: `plugin/src/codex/multiuser-readiness.ts:54-111`, `plugin/src/codex/session.ts:554-588`.
  - At startup it throws (`server.ts:579-580`).
  - At /doctor it only reports and does not disable the lane (see Non-blocking).
- **No fallback to the owner's app-server.** Met: `plugin/src/codex/public-lane.ts:402-406`, and `server.ts:676` passes `new PublicRouter(publicBackends)`. Verified by reading only; no test covers the server wiring (mutation M3b survived).
- **`[apps._default] enabled=false`.** Met: `public-home.ts:337-339`.
- **Owner MCP servers never reach a public role unless listed; credentials need `public_safe`.** Partly met: credentials are detected only by key name. See finding C1.
- **Leak paths I checked and found clean:**
  - HOME/CODEX_HOME and env (`public-home.ts:354-363`).
  - Cross-chat cwd: unchanged per-chat folders.
  - Credential copying: only auth.json, mode 0600.
  - Approvals and server requests: the public session has no `approve`, `chatAction` or `ask`, so all are declined (`session.ts:941`, `:989-1030`).
  - Subagents: `multi_agent_v2` is opt-in in the owner config and the public config.toml is written from scratch. Not in `PUBLIC_FEATURES_OFF`; see Non-blocking.
  - Startup rollback: an error in prepare or probe ends in `finally { shutdown() }`, which closes every pushed public session (`server.ts:309`, `:2504`).

### 2. Design
- **D1, verified, Blocking: public threads lost the permission-hook layer.**
  - Before this change, public threads ran on the owner's app-server, so the owner's `codex-permission-hook --thread-role` denied every tool call from them.
  - Now they run on a separate app-server whose config.toml (`public-home.ts:329-342`) has no `[hooks]` and no hooks.json.
  - The thread-role endpoint also asks only the owner session (`server.ts:2424`), so public thread IDs would come back `unknown` even with a hook.
  - What this contradicts:
    - `docs/design/multiuser-guest-spec.md:186`: "PreToolUse coverage per tool kind still unverified: keep the hook as second layer, not the only one".
    - `plugin/docs/claude-compatibility.md:61`, which still tells the owner that any tool call from a member or guest thread is denied by the hook.
    - `multiuser-readiness.ts:70-72` still requires that hook in the owner config, where it no longer guards public threads.
  - Consequence: the only thing between a guest and shell is the feature-flag layer. A renamed or newly added shell-type tool in a Codex update would hand guests a read-only shell, which can still read `~/.secrets`, `.env` and the owner's auth.json. Nothing would catch it at startup: the startup probe checks sandbox, MCP, skills and apps, not the tool list. The `id` canary runs only on a manual /doctor.
  - How I verified it: `tmp/demo/demo.ts` builds a guest home from an owner config that contains a hook; the generated config.toml has no hooks section (output in Evidence).
  - Minimal fix, either:
    - (a) Write a PreToolUse hook into each public config.toml that allows only `mcp__<allowlisted server>__*` and denies everything else, and add a startup check that it is present; or
    - (b) If the owner accepts a single layer: record that decision in the spec, fix `claude-compatibility.md:61`, and run the NO_SHELL canary at startup, not only at /doctor.
  - brief gap: the executor's brief described the new app-server design but did not say the hook layer must be carried over to public homes or consciously dropped.

### 3. Code
- **C1, verified, Non-blocking: credentials outside key names pass without `public_safe`.**
  - `public-home.ts:186-187,241-243` checks only top-level key names.
  - Credentials inside `args` (`["--api-key", "sk-…"]`) or in a `url` query string (`?access_key=…`) are copied to the guest home with no `public_safe` flag. Demo output in Evidence.
  - The owner still has to list the server by name, which is why this is not Blocking.
  - Fix: also scan string values of `args`, `url` and `command` with the credential regex (or a `=`/`sk-`/long-token pattern), and require `public_safe` on a match.
- **C2, verified, Non-blocking: the owner cannot see why multi-user mode refused to start.**
  - The startup error filter (`server.ts:2516`) lets through only known message prefixes.
  - Errors from `loadPublicPolicy` and `preparePublicHome` ("The public allowlist … invalid", "MCP server … carries credentials …", "Public skill …", "The owner CODEX_HOME has no auth.json") are replaced with "Krot Codex pilot could not start".
  - So the owner never sees the reason the docs promise.
  - Fix: add these prefixes to the regex. None of them contain secret values.
- **C3, suspicion, not verified:** three app-servers (owner, member, guest) refresh copies of the same ChatGPT auth.json independently. If OpenAI rotates refresh tokens on every use, one refresh can log out the other copies, the owner's included, until re-login. Each start re-copies the owner's file. Worth one live check before rollout.
- **Mutation-check survivors** (code correct as written; tests missing):
  - **M3b:** pointing `server.ts:676` at the owner session (`runner: codex`) breaks no test.
  - **M15:** skipping the startup probe throw (`server.ts:580`) breaks no test.
  - **M13:** treating a refused mcpServerStatus page as an empty or partial list (`session.ts:577`) breaks no test. For a guest with `mcp = []`, a refused first page would then pass the probe.
  - **M7:** dropping the `nextCursor != null` check (`multiuser-readiness.ts:59`) breaks no test.
  - **M4b:** dropping `header` from `CREDENTIAL_LIKE` is a no-op, because `http_headers` and `env_http_headers` are in `CREDENTIAL_KEYS`. No action needed.

**Gate artifact:** there is no `sources/` folder and no `<job id>-gate-results.json` for the reviewed job, and the repo has no `scripts/check.sh`. That gate evidence is missing; I ran the tests myself instead (see Evidence).

### Blocking
- `plugin/src/codex/public-home.ts:329-342`: public homes have no PreToolUse permission hook. This contradicts `docs/design/multiuser-guest-spec.md:186`, and `plugin/docs/claude-compatibility.md:61` wrongly says it is active. Add a hook that allows only the allowlisted MCP tools (plus a startup check for it), or get the owner's explicit decision to drop the layer, fix the docs and run the NO_SHELL canary at startup.

### Non-blocking
- `plugin/src/codex/public-home.ts:186-187,241-243`: credentials in `args`/`url` values are not detected, so such a server reaches guests without `public_safe`.
- `plugin/src/codex/server.ts:2516`: errors from public-home and the allowlist are hidden behind "could not start"; add their prefixes.
- `plugin/src/codex/server.ts:676,580`: no test covers routing to PublicRouter or the startup probe throw (M3b, M15 survive).
- `plugin/src/codex/session.ts:577` and `plugin/src/codex/multiuser-readiness.ts:59`: no test for a refused later mcpServerStatus page or a leftover `nextCursor` (M13, M7 survive).
- `plugin/src/codex/server.ts:1289-1290`: a failed probe at /doctor only reports; the lane keeps serving. Consider marking that backend as not alive.
- `plugin/src/codex/public-profile.ts:15-17`: add `multi_agent` and `multi_agent_v2` to `PUBLIC_FEATURES_OFF` as defense in depth (learning-review already turns them off).
- `plugin/src/codex/public-home.ts:345` (suspicion): the shared ChatGPT refresh token may rotate across three app-servers; verify live.

## Evidence
- `git rev-parse HEAD` → e41795d794834d2848c02b763f657844ccbe8566, the reviewed commit.
- `bun install --frozen-lockfile` → zod 3.25.76 (zod was already in package.json; the diff adds no dependency). The first test run failed only because node_modules was missing.
- `cd plugin && bun test multiuser public` → 41 pass, 0 fail.
- `bun test` → 440 pass, 0 fail, 59 files.
- `node_modules/.bin/tsc --noEmit -p .` → TSC_OK.
- **Mutations:** scratch copies in `<job>/tmp/mut/<id>`, specs in `tmp/mut/bin/specs.json`, runner `tmp/mut/bin/mutate.py`, each run with `bun test multiuser public`. Nothing committed.
  - **Killed (17):**
    - M1 skip MCP comparison
    - M2a app/list missing accepted
    - M2b app/list error turned into an empty list
    - M2c non-empty app/list accepted
    - M3a router falls back to another live backend
    - M3c `alive()` ignored
    - M4a public_safe check skipped
    - M4c unlisted owner servers copied
    - M5a system-scope filter dropped
    - M5b system-scope filter inverted
    - M6 skill loading errors ignored
    - M8 full env passed through
    - M9 guest web_search live in config.toml
    - M10 per-thread web_search live
    - M11 missing skills/list accepted
    - M12 `apps._default` enabled
    - M14 symlinked skill accepted
    - M16 missing role defaults to member
  - **Survived (5):** M3b (server uses the owner runner), M4b (`header` dropped from the regex, a no-op), M7 (nextCursor check dropped), M13 (refused MCP page accepted), M15 (startup probe throw skipped).
  - All five mutations the brief named turned red at the unit level. The owner-fallback guard has a wiring-level gap (M3b).
- **Demo** (`tmp/demo/demo.ts`, fake values only): a guest allowlist with `mcp = ["docs","remote"]` and an owner config with `args = ["--api-key", "sk-FAKE…"]`, `url = "…?access_key=FAKE"` and a `[[hooks.PreToolUse]]` entry built a public config.toml that contains both servers with the fake credentials and no hooks section.
- **Files read:** `public-home.ts`, `public-lane.ts` (router), `public-profile.ts`, `multiuser-readiness.ts`, `session.ts` (probe, runPublic, requestApproval, receive), `server.ts` (wiring, shutdown, /doctor, the thread-role endpoint at 2424, the error filter at 2516), the spec and compatibility docs.

## Not done / uncertain
- No live Codex 0.172 run. These stay unverified:
  - refresh-token rotation across the copied auth.json (C3);
  - whether Codex adds any tool beyond the disabled features (e.g. `view_image`, which reads arbitrary image paths);
  - whether system-level `/etc/codex` config or skills appear (the probe would catch MCP, skills and apps, but not tools).
- Multi-user mode combined with `KROT_CODEX_PROXY` is not analysed. Public app-servers run without the sudo proxy, and the owner's CODEX_HOME seen by the bridge user may not be the proxied one. `multiuserProblems` does not reject that combination.
- No gate-results file and no `scripts/check.sh`, so I have no daemon-recorded acceptance run. My own test and tsc runs are above.
- Rating D1 as Blocking is my judgement: it rests on the spec's explicit "keep the hook" rule and the now-wrong doc line, not on a live exploit. The orchestrator or owner may accept a single layer instead (fix option b).
- I did not read the parallel sol review.

## Forks
- Rated the missing hook layer Blocking / rejected rating it Non-blocking because the feature flags are set twice / the design spec explicitly requires the hook as a second layer and the owner-facing docs claim it.
- Ran mutations with the `multiuser public` filter / rejected the brief's literal `multiuser`, which matches only multiuser-readiness.test.ts / the router, home and session guards live in other test files.
- Added 17 mutations beyond the 5 requested / rejected sticking to exactly 5 / cheap to run, and they exposed the M13 and M15 test gaps.
- Did not use subagents / rejected delegating parts of the review / the diff is small enough to read whole, and delegation would anchor on my hypotheses.

## Progress
- 11:46 UTC Read commits, diff stat and full source diff of f2e9854..e41795d
- 11:47 UTC Traced session.ts (probe, runPublic, approvals) and the server.ts wiring, shutdown, hook endpoint and error filter
- 11:48 UTC Checked docs/spec changes, readiness checks and subagent feature handling
- 11:49 UTC Installed deps (frozen lockfile); baseline 41/41 public tests green
- 11:50 UTC Ran 22 mutations in tmp/mut: 17 killed, 5 survived
- 11:51 UTC Demo of public home build: credentials in args/url copied, no hooks
- 11:52 UTC Full suite 440/440, tsc OK; PROGRESS.md updated; report written
