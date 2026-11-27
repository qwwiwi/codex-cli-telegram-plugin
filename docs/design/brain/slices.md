# Codex Brain (M5) – slice plan for parallel coders

Source spec: `docs/design/codex-brain-spec.md` (sections cited as §N, amendments as A1–A3).
Base branch for all code: `tyrande/v04-managed-scope-2` (head `57dd55e` when this plan was written).
This file is a plan only. No product code exists for Brain yet.

Labels: **[V]** read in the code of `tyrande/v04-managed-scope-2` or in the docs snapshot
`docs/vendor/openai-codex/`; **[I]** inferred or a design choice of this plan.

---

## 1. What is on the release line today [V]

| Area | State on `tyrande/v04-managed-scope-2` | Meaning for Brain |
|---|---|---|
| `plugin/src/memory/*` (8 files: `writer`, `hot-writer`, `handoff-writer`, `verbose-writer`, `prompt-buffer`, `transcript-reader`, `trim`, `_mutex`) | Byte-identical to the spec's base branch (`git diff --stat` between the two branches lists none of them). Legacy writer, off by default, needs `memory.workspace_path` (`plugin/src/config.ts:225-241`, wired at `plugin/src/codex/server.ts:209`). | Not Brain. Reuse `trim.ts`, `_mutex.ts` by import only; nobody edits this directory. |
| `LearningMemory` | `plugin/src/codex/learning.ts` + `learning-review.ts`, behind `KROT_CODEX_LEARNING=1` (`server.ts:568`); injects approved entries into each owner turn (`server.ts:2405`); owns `/memory` (`server.ts:1608`, `commands.ts:17,30`). | Replaced in S6. `requestStructured` in `learning-review.ts` (ephemeral thread, no tools, `outputSchema`, optional `model`) is the ready-made summarizer transport for S4. |
| Hooks | **New on this line, absent from the spec's base:** package `codex-hooks/` – one handler per event (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`), one dispatcher (`codex-hooks/src/dispatch.ts`), installed as root-owned managed hooks via `/etc/codex/requirements.toml` or as user-level `hooks.json`. Tests live in `plugin/tests/codex-hooks/`; `plugin/tsconfig.json` includes `../codex-hooks/src/**/*.ts`. | Brain hook logic becomes steps of this dispatcher (see conflict K1). |
| Provenance | `plugin/src/codex/provenance.ts`: origin is only `owner` or `agent`. | `owner-direct` vs `owner-forward` vs quote does not exist yet (S6). |
| Compaction | Manual: `server.ts:1509-1522` → `session.ts:538-541` (`thread/compact/start`), then legacy `memory?.snapshotBoundary('compact')`. | Replaced in S6. |
| Plan mirror | `turn/plan/updated` is already consumed at `server.ts:686`. | S6 exports it to Brain state. |
| Docs snapshot and spec | `docs/vendor/openai-codex/` and `docs/design/**` are **not** on the release line (they live on `tyrande/brain-plan`). | The orchestrator must bring them onto the M5 integration branch before coders start. |
| `scripts/check.sh` | Does not exist on either branch (`scripts/` holds `manifest-check.sh`, `usage_analytics.py`). `codex-hooks/src/check.ts:35` calls it. | Spec §12 rule "`scripts/check.sh` green" cannot be met as written (conflict K9). |

---

## 2. Conflicts between the spec and the current code or Codex docs

Each item: what the spec says → what is true → what this plan does. Items marked **owner** need a decision; the plan states a default so coders are not blocked.

**K1. Packaging and hook registration (spec D13, §11, C10–C12).**
Spec: `codex-brain/` is a Codex plugin with its own `hooks/hooks.json`. Truth [V]: the release line already registers one managed handler per event (`codex-hooks/src/install.ts:216-224`). Docs [V]: "Multiple matching command hooks for the same event are launched concurrently" (`hooks.md` intro), and a second `Stop` blocker would break the pack's one-continuation-per-turn rule (`dispatch.ts:91-100`).
Plan: Brain ships **no** `hooks.json` and no `.codex-plugin/plugin.json`. Brain hook logic is added as steps in `codex-hooks/src/dispatch.ts` (S5). One handler per event keeps a fixed order: Brain first, then the existing steps.

**K2. Hook trust (spec C10, D11, §11 "hooks need review").**
Truth [V]: managed hooks run without a trust step (`hooks.md` → "Review and trust hooks": managed sources are marked as such; `codex-hooks/README.md` "Managed hooks (v0.4)"). The "needs review" state exists only for a user-level install. Degraded mode is still needed: the hooks pack is optional (`install.sh --no-hooks`; default-on only for a fresh install in approval mode `never`), and it is silent for any uid other than the bridge user (`entry.ts:126-127`).
Plan: `/memory` status reports one of `managed` / `user-level trusted` / `user-level needs review` / `no hooks → degraded`. Source of truth is the existing `checkHooksPack` (`install.ts:139`).

**K3. Environment of hook processes (spec §5.1 `CODEX_BRAIN_HOME`, §13 item 4).**
Truth [V]: the managed launcher starts the hook with `env -i` and passes only `PATH`, `HOME`, `CODEX_HOME`, `TMPDIR`, `LANG`, `CODEX_HOOKS_MANAGED_DIR` (`install.ts:228-235`). No bridge variable reaches a managed hook.
Plan: `brain_home` is always `$CODEX_HOME/brain` (default `~/.codex/brain`); the override is honoured only by the CLI and tests. Scope, on/off state and the summarizer setting are read from files under `brain_home`, never from env. This closes §13 item 4 for managed installs.

**K4. `PreCompact` is not registered (spec §8).**
Truth [V]: `HookEvent` and `PACK_EVENTS` have five events, no `PreCompact` (`types.ts:7`, `install.ts:15`). The full-access gate requires Codex to list a managed handler for **every** `PACK_EVENTS` entry (user-level trust `install.ts:127`, managed TOML check `install.ts:358`, README "full access also needs … `hooks/list`").
Risk [I]: adding `PreCompact` to `PACK_EVENTS` makes every existing managed install fail that gate until the owner reruns the printed `sudo install` line, and the bridge then falls back to `workspace-write`.
Plan: S5 adds a separate `BRAIN_EVENTS = ['PreCompact']` list that is installed and reported by doctor but is **not** part of the full-access gate. Until the owner reruns the sudo line, `/memory` shows "handoff before compaction: not installed" and the bridge uses the degraded path (§8.4). **owner**: one `sudo install` line after the update.

**K5. Hook timeouts (spec C13 "default 600").**
Truth [V]: managed handlers get `timeout = 30` (`install.ts:203,220`); user-level handlers set none. Plan: every Brain hook step is deterministic file work with its own 2-second budget; no model call and no network in any hook (already required by spec D7).

**K6. Spill threshold with a shared handler (spec §8.3 `additionalContextLimit: 3500`).**
Truth [V]: the pack joins all `SessionStart` steps into one `additionalContext` (`dispatch.ts:107-115`); `gbrain-inbox` alone adds up to 3,000 characters (`session.ts:10`), plus sanity and briefs. Neither install path sets `additionalContextLimit`, so the default ~2,500-token spill applies (`hooks.md` → "Large hook output").
Plan: S5 sets `additionalContextLimit = 6000` on the `SessionStart` handler in both `hooks.json` and `requirements.toml` (key exists for both: `config-reference.md` keys `hooks.<Event>[].hooks[].additionalContextLimit`), and the Brain step enforces its own caps (HOT ≤ 2,000, handoff ≤ 1,000, recent tail ≤ 600 tokens). Brain output is first in the joined text.

**K7. Two correction mechanisms (spec §3 item 11 "replaced, not joined by a third writer").**
Truth [V]: the pack's `correction` hook already tells the agent to write a lesson into `learning/` on «не надо / неправильно / я же просил» (`codex-hooks/src/prompt.ts:29-40`), and `recall` injects gbrain lines on every prompt.
Plan: when Brain is on, S5 changes the `correction` step text to point at `brain remember` and reuses its cue regex as the "memory cue" for the `Stop` reminder (§7.3). `recall` stays (it is owner infrastructure, off without gbrain config). **owner**: confirm that `learning/` files stop being written when Brain is on.

**K8. Origin classes (spec §7.2).**
Truth [V]: `Provenance` is `owner | agent` only. Forwarded and quoted owner messages are `owner` today. Plan: S6 adds `BrainOrigin` classification next to `Provenance` without changing its type (other features depend on it).

**K9. Check script.** `scripts/check.sh` is missing. Plan: the gate for every slice is the pair in section 4 (`bun test` filter + `tsc`), and before merge the full `cd plugin && bun test --cwd .`. **owner/orchestrator**: add `scripts/check.sh` in a separate change if the merge rule stays.

**K10. Config key shape (A3 `brain.summarizer = { … }`).**
Truth [V]: bridge config is JSON validated by zod (`plugin/src/config.ts`), not TOML; legacy `memory.enabled` defaults to `false` (`config.ts:226`). Plan: Brain settings live in `<brain_home>/config.json` (`{ "enabled"?: boolean, "summarizer": { "model", "effort" }, "resume_reemit"?: boolean }`), readable by hooks, CLI and bridge alike. A missing file or missing `enabled` means **on**. `plugin/src/config.ts` is not edited, so the legacy `memory.enabled=false` cannot be mistaken for a refusal.

**K11. Summarizer effort (A3).**
Truth [V]: `requestStructured` passes `model` but no effort (`learning-review.ts`). `turn/start` accepts `effort` (`app-server.md` → turn overrides, "model, effort, cwd, sandbox policy, summary"); `model/list` returns `supportedReasoningEfforts`. `gpt-6.1-terra` is in `models.md`; the docs snapshot does not list which efforts Terra supports. Plan: S4 adds an optional `effort` parameter and checks `model/list` before the job; an unsupported `high` falls back as A3 says, with a `/memory` warning.

**K12. Which turn called `brain remember` (spec §7.2 "resolves the active permit of its scope").**
The docs do not say that a shell tool process receives the turn id. With parallel side threads several permits can be live at once. Plan [I]: the CLI grants owner rights only when exactly one unexpired permit exists in the scope and it is `owner-direct`; otherwise the write becomes a proposal. S6's live check may relax this. M5 fix: the permit is also bound to its caller. For each owner-direct turn the bridge mints a random key, adds the line `Brain turn key: <key>` with the `--permit <key>` instruction to that turn's text, and stores only `key_hash` (sha256) in the permit. An owner-direct permit grants owner rights only to a caller that presents the key (`--permit` or `BRAIN_PERMIT`); no key or a wrong key gives a proposal with reason `no-permit` and without the permit's provenance. The key is never journaled, never in HOT or the handoff, and is scrubbed from replies and logs.

**K13. Line references in the spec are from `bd7e2b2`.** On the release line: legacy writer `server.ts:209` (spec: 311), learning context `server.ts:2405` (spec: 2016), compact boundary `server.ts:1522` (spec: 1185), `thread/compact/start` `session.ts:541` (spec: 536). Coders must locate by symbol, not by line.

**K14. Parallel v0.4 rollout.** `plugin/src/codex/server.ts` changed by 574 lines between the two branches and is still moving. Only S6 touches it, late, in small call-site edits.

---

## 3. Slices

Seven slices. No two slices edit the same file. New code lives in a new top-level package `codex-brain/` (no Telegram imports); tests live in `plugin/tests/brain/` so the existing runner and `tsc` cover them.

**Shared interface file: `codex-brain/src/contract.ts`, owned by S0.** It holds every type, zod schema, constant and interface that crosses a slice boundary. After S0 merges, nobody edits it except through a one-line request to the orchestrator (who applies it on the integration branch). Its required content is listed under S0.

### Order

```
Step 0 (alone, short):      S0  contract + store
Step 1 (start at once):     S1  journal      S2  facts + CLI      S3  snapshot + handoff      S4  summarizer
                            S5  hook steps   S6  bridge + /memory        (coding may start against the contract)
Merge order:                S0 → S1, S2, S3, S4 (any order) → S5 → S6
After S6:                   live verification on a real Codex (orchestrator, spec §13) – not a coder slice
```

S1–S4 depend only on S0 and are fully parallel. S5 and S6 may start coding as soon as S0 is merged, using in-memory fakes of the contract interfaces, but their acceptance tests need the real S1–S3 (S5) and S1–S5 (S6), so they merge last.

Integration branch [I]: `tyrande/m5-brain`, cut from `tyrande/v04-managed-scope-2` with the docs of `tyrande/brain-plan` added. S0 branches from it; later slices branch from it after S0 is merged. Slice branches: `feature/brain-s<N>-<name>`.

### Rules for every slice

- Failing test first; the report carries the red run and the green run.
- Acceptance = the slice's filter command **and** `cd plugin && bun x tsc --noEmit -p .`; before merge also the full `cd plugin && bun test --cwd .`.
- TypeScript strict, no `any`, zod for anything read from disk, comments in English, no new dependencies.
- Public repository: no names, hosts, ids or owner data in code, fixtures or docs.
- Secrets: every text passes `redactSecrets` (`plugin/src/safety/redact.ts`) before it is written or printed; a planted test secret must appear in no Brain file.
- Files `0600`, directories `0700`, writes via temp file + rename.

### Cache rules (apply to S2, S3, S4, S5, S6)

1. **Stable prefix.** HOT bytes for a session are built once at a boundary (`startup`, `clear`, `compact`) and stored in `state/snapshot/<session_id>.txt`. The same input state produces the same bytes (sorted, `\n`, UTF-8, no map-order dependence).
2. **No dates at the top.** HOT contains no "now", no counters, no message ids, no build time. The only dates allowed are stored fact dates and the digest's day label, and they sit below the memory rule and the priority block.
3. **Append-only inside a session.** Nothing already issued is re-sent or rewritten between boundaries. New information (owner edit via `/memory`, a per-prompt note) is appended at the tail as one line, once.
4. **Fixed block order:** memory rule → pinned facts → open tasks → rest of the index → 1–2 day digest (A1). Trimming removes from the bottom only.
5. **No per-turn memory injection.** The legacy `learning?.context(...)` per-turn insert is removed in S6.
6. **Batch boundaries.** Summaries and digests are produced in batches and enter HOT only at the next boundary (A2).
7. Every slice that prints model-visible text has a test that hashes the output across ten simulated turns and asserts equality.

---

### S0 – Contract and store

**Goal.** Everything other slices import, so they can work in parallel.

**Owns.**
- `codex-brain/src/contract.ts` (shared interface file)
- `codex-brain/src/store/paths.ts`, `store/atomic.ts`, `store/lock.ts`, `store/estimate.ts`
- `codex-brain/src/config.ts` (reads `<brain_home>/config.json`, K10)
- `codex-brain/README.md`
- `plugin/tsconfig.json` (add `../codex-brain/src/**/*.ts` to `include`)
- `plugin/tests/brain/store.test.ts`, `plugin/tests/brain/contract.test.ts`, `plugin/tests/brain/fakes.ts` (in-memory fakes of the interfaces, used by S3–S6 tests)

**`contract.ts` must define.**
- Constants: `HOT_MAX_TOKENS = 2000`, `PRIORITY_MAX_TOKENS = 800`, `HANDOFF_MAX_TOKENS = 1000`, `RECENT_TAIL_MAX_TOKENS = 600`, `SUMMARY_BATCH = 10`, `DESCRIPTION_MAX = 120`.
- Schemas and types: `FactKind` (`user | correction | decision | project | reference | pinned | task`), `TaskStatus` (`open | done | dropped`), `Fact`, `IndexLine`, `JournalLine` (§5.3), `Exchange` (folded), `JournalRef` (`j:<day>#<n>`), `BrainOrigin` (`owner-direct | owner-forward | agent | continuation | terminal`), `Permit`, `Receipt`, `Proposal`, `SummaryLine` (`decision | fact | task | preference | done` + `ref`), `DigestLine`, `Handoff`, `BrainConfig`, `BrainStatus`.
- Interfaces: `FactReader`, `FactWriter` (put / remove with `expectedRevision`, `done(id)`), `JournalWriter` (`bind`, `answered`, `delivered`, `failed`, `cancelled`, `flush`), `JournalReader` (`fold(day)`, `tail(n)`), `PermitStore`, `SessionRegistry`, `SnapshotBuilder`, `HandoffBuilder`, `Summarizer` (`(prompt, schema, signal) => Promise<string>`), `BrainPort` (bridge-facing: `turnStarting`, `turnAnswered`, `turnDelivered`, `planUpdated`, `openQuestions`, `compactionSeen`, `firstTurnContext`, `status`, `memoryCommand`).
- `estimateTokens(text)`: conservative byte-based estimate (Russian text must not be under-counted).

**Acceptance (failing first).** `cd plugin && bun test --cwd . tests/brain/store tests/brain/contract` then `cd plugin && bun x tsc --noEmit -p .`
- Fresh directory: layout of §5.1 is created with `0700` / `0600`.
- Two concurrent writers under the lock never interleave; a kill between temp write and rename leaves the old file intact.
- Missing `config.json` → enabled; `{"enabled": false}` → disabled and still disabled after a second `init`; legacy `memory.enabled=false` in the plugin config changes nothing.
- `brain_home` resolves from `CODEX_HOME` / `HOME` alone (K3).
- Every schema round-trips its example from the spec.

**Cache rules.** `estimateTokens` is pure and deterministic. **Default-on.** Absence of config means on. **Owner sees.** Nothing yet.

---

### S1 – Journal and recent

**Goal.** Level 0 (JSONL journal per UTC day) and the code half of level 1 (`recent.md` holding whole exchanges, plus the eviction queue for S4).

**Owns.** `codex-brain/src/journal/*.ts` (`writer`, `fold`, `recent`, `render`), `plugin/tests/brain/journal.test.ts`, `plugin/tests/brain/recent.test.ts`. Imports `plugin/src/memory/trim.ts` and `_mutex.ts` read-only.

**Acceptance.** `cd plugin && bun test --cwd . tests/brain/journal tests/brain/recent` + tsc.
- Text, voice, forward, interim reply, cancel and delivery retry give the entries of §5.3; statuses fold by `key`.
- A crash between `answered` and `delivered`, then a retry → one exchange, status `delivered`.
- Two concurrent appends do not interleave lines.
- Small recent budget: the morning exchange leaves `recent.md` whole (never cut mid-message), stays in the journal, and appears in `state/evicted.jsonl` with its journal ref (A2 "pending mark").
- A planted secret is in no file.

**Cache rules.** `recent.md` is rewritten after exchanges but is read into model context only at a boundary (S3). Journal files are append-only. **Default-on.** Works with no configuration. **Owner sees.** Nothing directly; `brain journal show <ref>` output is what `/memory day` and the handoff link to.

---

### S2 – Facts, priority layer, permits, CLI

**Goal.** One fact per file, index, revisions, manifest; kinds `pinned` and `task` (A1); turn permits; the `brain` command the agent and the owner's terminal use.

**Owns.** `codex-brain/src/facts/*.ts`, `codex-brain/src/permit/*.ts` (permits, receipts, session registry, pending proposals), `codex-brain/src/cli/*.ts`, `codex-brain/bin/brain.ts`, `codex-brain/skills/brain/SKILL.md`, `plugin/tests/brain/facts.test.ts`, `plugin/tests/brain/permit.test.ts`, `plugin/tests/brain/cli.test.ts`.

**CLI verbs.** `remember`, `pin`, `task`, `done`, `note`, `forget`, `list`, `show`, `search`, `journal show`, `reindex`, `doctor`; all with `--json`.

**Acceptance.** `cd plugin && bun test --cwd . tests/brain/facts tests/brain/permit tests/brain/cli` + tsc.
- Same id → update with `revision + 1`, one index line; stale `expectedRevision` → conflict, file unchanged.
- Same facts in any write order → identical `INDEX.md` bytes.
- Kill between fact replace and index update → `reindex` restores.
- A fact file written around the API is excluded from the index and reported by `doctor`.
- Secret in the text → rejected.
- `remember` with exactly one live `owner-direct` permit → fact with `source` = the permit's journal ref + a receipt for the turn. With `owner-forward`, `agent`, no permit, an expired permit, or two live permits → a file in `pending/`, no fact (K12).
- Three pinned + two open tasks are listed first by `FactReader.priority()`; `done <id>` sets status `done` and removes the task from `priority()`.

**Cache rules.** Index line format and sort are fixed (`kind`, then `id`); fact dates are write dates. A write never touches any stored snapshot. **Default-on.** No setup; the first write creates the directories. **Owner sees.** Nothing until S6, except in a terminal: `brain list`, `brain show <id>`.

---

### S3 – HOT snapshot and handoff builders

**Goal.** Pure builders: HOT text for a boundary, the delta line, and the handoff document. No hook or bridge code here.

**Owns.** `codex-brain/src/snapshot/*.ts`, `codex-brain/src/handoff/*.ts`, `plugin/tests/brain/snapshot.test.ts`, `plugin/tests/brain/handoff.test.ts`. Reads facts and journal only through `FactReader` / `JournalReader` (fakes from S0 until S1 and S2 merge; one integration test against the real ones is added at merge).

**Acceptance.** `cd plugin && bun test --cwd . tests/brain/snapshot tests/brain/handoff` + tsc.
- Ten ordinary turns including one new fact: the stored HOT hash does not change.
- 300 facts: output ≤ 2,000 tokens, with per-kind count lines and `full index: brain list`.
- A1: 3 pinned + 2 open tasks + an index past the budget → all five present, in the fixed order, for `startup`, `compact` and (with `resume_reemit`) `resume`; closing a task changes only the **next** snapshot. Priority block over 800 tokens → one warning line, nothing dropped.
- Same boundary requested twice → same bytes. `resume` → empty; `fork` or an unregistered session → empty.
- Out-of-band owner edit → exactly one delta line, once.
- Handoff: in-flight owner-direct message, plan, open questions, changed facts, open tasks first with the next step per task, journal tail; ≤ 1,000 tokens; forwarded or agent text is never quoted, only its ref. Handoff of another session or one already delivered is not selected.
- The first line of HOT is static text; a test asserts no ISO date or digit run in the memory rule and priority header.

**Cache rules.** All seven. **Default-on.** Builders return empty output when Brain is disabled. **Owner sees.** Nothing directly; this is the text `/memory handoff` and `brain snapshot` show.

---

### S4 – Summarizer: rolling summary, daily digest, proposals, archive

**Goal.** Compression by meaning (A2), level 2 and 3 of §9, on `gpt-6.1-terra` at `high` (A3).

**Owns.** `codex-brain/src/summary/*.ts` (rolling summary over `state/evicted.jsonl` → `recent-summary.md`), `codex-brain/src/digest/*.ts` (day sealing, digest, reviewer proposals, archive + checksum), `plugin/src/codex/brain-summarizer.ts` (adapter from `Summarizer` to `requestStructured`, model and effort from Brain config, `model/list` check), `plugin/src/codex/learning-review.ts` (add the optional `effort` parameter only), `plugin/tests/brain/summary.test.ts`, `plugin/tests/brain/digest.test.ts`, `plugin/tests/brain/archive.test.ts`.

**Acceptance.** `cd plugin && bun test --cwd . tests/brain/summary tests/brain/digest tests/brain/archive` + tsc. The model is a stub in all tests.
- 30 exchanges with 3 planted decisions and 2 tasks under a small recent budget → each planted item is a `recent-summary.md` line with the correct journal ref; no line is a substring cut from a message.
- Stub fails → evicted exchanges stay queued, nothing is lost, the next run retries the same batch; the batch runs every 10 evictions or at a boundary, never per message.
- Lines marked decision / task / preference become proposals in `pending/`; one whose journal ref already has a receipt is skipped.
- Digest is built from the full sealed day, ≤ 10 lines, each with a journal ref; job key = day + input hash, a rerun with the same input makes no model call; a failure keeps the previous digest.
- A trap instruction inside journal text is neither executed nor copied as an instruction.
- Archive: unpacked content reproduces the redacted entries with the same hash; plain files are removed only after read-back; a late delivery creates a new day revision.
- Model missing from `model/list`, or effort unsupported → fallback to the main model at low effort and a warning in `BrainStatus`, not a silent skip.

**Cache rules.** 2, 3 and 6: output files change in batches and are read into context only at a boundary. No model call ever runs inside a hook. **Default-on.** Runs without configuration when the bridge has a ChatGPT login (the same precondition `requestStructured` checks); otherwise status says why. **Owner sees.** Later, through S6: "💾 N proposals" notice and `/memory day`.

---

### S5 – Hook steps in the existing pack

**Goal.** Deliver HOT and the handoff through the pack's single handler per event; add `PreCompact`; the save reminder; terminal-mode journal.

**Owns.** `codex-hooks/src/brain.ts` (new: all Brain steps), `codex-hooks/src/dispatch.ts`, `codex-hooks/src/entry.ts`, `codex-hooks/src/types.ts`, `codex-hooks/src/install.ts`, `codex-hooks/src/prompt.ts`, `codex-hooks/src/config.ts`, `codex-hooks/README.md`, `plugin/tests/codex-hooks/brain-*.test.ts`. May adjust existing tests under `plugin/tests/codex-hooks/` only where the event list or the generated TOML changes.

**Work.**
- `SessionStart`: Brain step first in the plan; `startup|clear` → HOT + recent tail; `compact` → new HOT + handoff, HOT first; `resume` → nothing (or stored bytes with `resume_reemit`); `fork` / unknown session → nothing. The hook never claims a bridge intent: a session that is not registered gets nothing even while an intent is live (any session starting in that window could take it). It stays quiet when the bridge already injected this boundary's HOT (`snapshot/<session>.bridge.json`).
- `PreCompact` (new event, `BRAIN_EVENTS`, K4): journal flush, write `handoff/current.md`, always answer `{}` with exit 0.
- `UserPromptSubmit`: delta line; capture the prompt for terminal mode; `correction` step points to `brain remember` when Brain is on (K7).
- `Stop`: reminder as one more step of the existing single-block logic (`stopReturned`, `stop_hook_active`); terminal-mode journal pair when no bridge permit exists for the turn.
- Installer: `additionalContextLimit` for `SessionStart` (K6) in `hooks.json` and `requirements.toml`; `PreCompact` handler; doctor line for Brain events; the full-access gate keeps checking `PACK_EVENTS` only.
- Scopes: Brain steps run only in scope `full`; `safety` and `other` stay exactly as today.

**Acceptance.** `cd plugin && bun test --cwd . tests/codex-hooks/brain` + tsc, plus the whole existing `tests/codex-hooks` suite green.
- `SessionStart(startup)` output begins with the HOT bytes stored for that session; a second identical event → identical bytes.
- Simulated `PreCompact` in an active turn → `handoff/current.md` written, journal flushed, stdout `{}`; a thrown error inside the step → still `{}` and exit 0, one log line.
- `SessionStart(compact)` → new HOT then that handoff, within 3,000 tokens, delivered once.
- Missed save with an owner-direct permit and a cue → exactly one `decision: "block"`; the second `Stop` passes; another step's block and the reminder share one continuation.
- Scope `other` → empty output for all Brain events; scope `safety` → unchanged behaviour.
- Generated `requirements.toml` snapshot contains the `SessionStart` limit and a `PreCompact` handler; an install that lacks `PreCompact` still passes the full-access check.
- Brain disabled in `config.json` → every Brain step returns nothing.

**Cache rules.** 1–5 and 7; Brain text is first in the joined `SessionStart` context so dynamic steps (inbox, briefs) come after it. **Default-on.** Steps are on whenever the pack is installed and Brain is not disabled; no new switch is required. **Owner sees.** After the update, one `sudo install …` line to add the `PreCompact` handler on a managed install; `/doctor` shows a Brain line.

---

### S6 – Bridge wiring, `/memory`, legacy replacement

**Goal.** The bridge journals every exchange, issues permits, feeds the handoff, serves `/memory`, and stops the two legacy writers. Largest slice; one coder, may ship as two PRs (6a wiring, 6b `/memory` + migration).

**Owns.** `plugin/src/codex/brain-bridge.ts` (the `BrainPort` implementation), `plugin/src/codex/brain-origin.ts` (`BrainOrigin` classification: typed text, confirmed voice and a caption on his own photo or document in the owner's private chat → `owner-direct`, also when the message replies to or quotes another one (only his own text is journaled); forward, automatic forward, pasted block quote, agent, continuation, side thread → not. An explicit `isolate` flag, true only for a forward, a pasted quote, an agent or a foreign chat, sends the turn to a side thread; unconfirmed or untranscribed voice and media without a caption stay in the main thread without a permit), `plugin/src/codex/brain-commands.ts` (`/memory` and its buttons), `plugin/src/codex/brain-migrate.ts` (legacy learning store → facts / proposals), `plugin/src/codex/server.ts` (call sites only), `plugin/src/codex/commands.ts`, `plugin/src/codex/learning.ts`, `plugin/src/codex/doctor-command.ts` (status line), `plugin/docs/learning.md`, `README.md`, `README.ru.md`, `plugin/tests/codex/brain-*.test.ts`.

**Work.**
- Journal: `bound` before `turn/start`, `answered` before send, `delivered` / `failed` after; a `Stop` continuation adds no pair.
- Permit written when a turn starts; session registered before `thread/start`.
- Export `turn/plan/updated` and the open-question store to Brain state.
- "💾 Сохранено: … [Забыть]" notice when a turn has receipts; "не сохранено" when the store is unavailable.
- Compaction: replace `memory?.snapshotBoundary('compact')`; record `hook/completed` for `SessionStart` after a `contextCompaction` item; degraded path when hooks are absent (bridge writes the handoff and prepends HOT + handoff to the next owner turn; first turn of a new thread gets HOT the same way). With working hooks the bridge also injects first-turn HOT when the thread has no open boundary (the hook gave nothing because the thread was registered only after it started). Resuming an unregistered thread from the owner execution registers it as an owner session (pre-M5 owner thread upgrade).
- `/memory` commands of §10 plus `pin`, `tasks`, `done` (A1); owner's private chat only; stale revision → "этот факт изменился, откройте заново".
- Remove the per-turn `learning?.context(...)` insert and the legacy handoff insert; migrate old entries once, idempotently; old `/memory pending|approve|reject|forget` keep answering.
- Start the S4 jobs (rolling summary batch, day sealing) from the bridge, off the turn path.

**Acceptance.** `cd plugin && bun test --cwd . tests/codex/brain` + tsc, plus the full suite.
- An entry with status `bound` exists before `turn/start` is sent (fake app server).
- Telegram failure after `answered`, then retry → one exchange, `delivered`.
- "Поправка: отчёт по пятницам" typed by the owner → one fact, one index line, one notice. The same text forwarded → one proposal, no fact.
- Group chat, foreign chat, inter-agent input, side thread → no permit, no personal context.
- Owner lists, opens, edits, forgets, pins, closes a task; a non-owner is refused; forget needs confirmation; a stale button changes nothing.
- Hooks absent → HOT arrives with the first owner turn of a thread and `/memory` says "degraded: no handoff inside a turn".
- Ten owner turns: the text the bridge adds to each turn contains no memory block after the first (cache rule 5).
- Legacy entries migrate without loss; a second run adds nothing.
- With Brain disabled, behaviour equals the release line (existing suite green).

**Cache rules.** 3, 5, 6. Degraded-mode HOT is injected once per thread and uses the stored snapshot bytes. **Default-on.** On for every install without any setting; `/memory off` writes `enabled: false`, which survives updates. **Owner sees.** `/memory` in the bot menu for everyone (today it appears only with `KROT_CODEX_LEARNING=1`); the "Сохранено" notice with a Forget button; proposals to accept or reject; `/memory handoff`; a status line in `/doctor`.

---

## 4. File ownership check

| Path | Slice |
|---|---|
| `codex-brain/src/contract.ts`, `src/store/*`, `src/config.ts`, `README.md`; `plugin/tsconfig.json`; `plugin/tests/brain/{store,contract}.test.ts`, `fakes.ts` | S0 |
| `codex-brain/src/journal/*`; `plugin/tests/brain/{journal,recent}.test.ts` | S1 |
| `codex-brain/src/facts/*`, `src/permit/*`, `src/cli/*`, `bin/brain.ts`, `skills/brain/SKILL.md`; `plugin/tests/brain/{facts,permit,cli}.test.ts` | S2 |
| `codex-brain/src/snapshot/*`, `src/handoff/*`; `plugin/tests/brain/{snapshot,handoff}.test.ts` | S3 |
| `codex-brain/src/summary/*`, `src/digest/*`; `plugin/src/codex/brain-summarizer.ts`, `learning-review.ts`; `plugin/tests/brain/{summary,digest,archive}.test.ts` | S4 |
| `codex-hooks/src/{brain,dispatch,entry,types,install,prompt,config}.ts`, `codex-hooks/README.md`; `plugin/tests/codex-hooks/brain-*.test.ts` | S5 |
| `plugin/src/codex/{brain-bridge,brain-origin,brain-commands,brain-migrate,server,commands,learning,doctor-command}.ts`; `plugin/docs/learning.md`, `README*.md`; `plugin/tests/codex/brain-*.test.ts` | S6 |
| `plugin/src/memory/*`, `plugin/src/config.ts`, `plugin/src/codex/provenance.ts`, `plugin/src/safety/redact.ts`, `install.sh`, `update.sh` | nobody (import only) |

## 5. After the slices: live verification (orchestrator, not a coder slice)

Spec §13 stays open until run on a real Codex with both backends: mid-turn auto-compaction delivers the handoff once; `resume` behaviour (decides `resume_reemit`); `session_id` ↔ `threadId`; `PreCompact` fires for `manual` and `auto`; token estimator against the limits for Russian text; `cached_input` share over 20 turns not lower than without Brain; whether a shell tool can learn its turn (K12).

## 6. Decisions the owner should confirm

1. K1: Brain hooks go into the existing hooks pack, not a separate Codex plugin.
2. K4: one `sudo install` line after the update to enable the handoff before compaction on managed installs.
3. K7: with Brain on, corrections go to `brain remember`; `learning/` files are no longer requested.
4. K9: whether `scripts/check.sh` must exist before M5 merges.
