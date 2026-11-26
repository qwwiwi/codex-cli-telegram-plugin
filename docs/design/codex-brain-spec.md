# Codex Brain – final architecture spec

Status: design only, no product code yet. Audience: coders who implement the slices in section 12.
Owner-facing version (Russian, phone layout): `report/codex-brain-final.html`.

This spec merges two independent plans:

- Plan A – `docs/design/brain/plan-a-fable.html`
- Plan B – `docs/design/brain/plan-b-astra.md`

and adds the handoff-after-compaction requirement (section 8).

Evidence labels used below:

- **[V]** verified: read in the docs snapshot `docs/vendor/openai-codex/` (cited as file → heading) or in this repository's code (cited as `path:line` at base commit `bd7e2b2`).
- **[I]** inferred / our design: not stated by the docs. Every [I] item that the design depends on has an acceptance test in section 12 or an entry in section 13.

Nothing here was run against a live Codex CLI. The docs snapshot is dated 2026-11-26 (`docs/vendor/openai-codex/README.md`).

---

## 1. Goal and owner requirements

Codex Brain is the memory module of the public Codex Telegram plugin. Behavioural contract for the owner:
"I corrected the agent → it wrote it down → I can see and change it → a new conversation remembers → a compacted conversation continues where it stopped."

| # | Requirement | Where satisfied |
|---|---|---|
| R1 | On by default | §11, slice S0 |
| R2 | Cache-first: HOT is byte-stable, rewritten only at startup / clear / compact | §6, slice S4 |
| R3 | One fact per file + one-line index | §5.2, slice S2 |
| R4 | Journal per day | §5.3, slices S1, S5 |
| R5 | Three compression levels | §9, slices S1, S9 |
| R6 | Hooks remind the agent to write | §7.3, slice S6 |
| R7 | `/memory` in Telegram | §10, slice S8 |
| R8 | Handoff after compaction: `PreCompact` writes handoff + journal flush; `SessionStart` `source=compact` injects handoff + HOT before the next model request, including mid-turn auto-compaction | §8, slice S7 |

Non-goals for v1: group chats and foreign chats get no memory; team ("fleet") memory over MCP ships disabled; no vector search; Codex native memories are not used.

---

## 2. Codex capabilities this design relies on

Every capability is cited as docs file → heading. All rows are **[V]** unless marked.

| # | Capability | Source |
|---|---|---|
| C1 | `AGENTS.md` chain is built once per run; combined size limit `project_doc_max_bytes`, 32 KiB by default. There is no documented file-include syntax. | `guides-agents-md.md` → "How Codex discovers guidance" |
| C2 | `SessionStart` has `source` = `startup`, `resume`, `clear`, `compact`, `fork`; `matcher` is applied to `source`. Plain stdout or `hookSpecificOutput.additionalContext` is added as extra **developer** context. | `hooks.md` → "SessionStart" |
| C3 | After Codex compacts a root session, `SessionStart` hooks matching `source: "compact"` run before the next model request. This also applies when automatic compaction happens in the middle of a turn: the context is delivered to the immediate continuation. `continue: false` ends the turn. | `hooks.md` → "SessionStart" |
| C4 | `PreCompact` runs before compaction; `matcher` applies to `trigger` (`manual`, `auto`); input has `turn_id`, `trigger` plus common fields. **Plain stdout is ignored.** `continue: false` stops before compacting. | `hooks.md` → "PreCompact" |
| C5 | `PostCompact` runs after compaction; plain stdout is ignored; it has no `additionalContext`. | `hooks.md` → "PostCompact"; "Common output fields" |
| C6 | Common hook input: `session_id`, `transcript_path`, `cwd`, `hook_event_name`, `model`. The transcript format is not a stable interface. | `hooks.md` → "Common input fields" |
| C7 | Each model-visible hook-output message is limited to roughly 2,500 tokens by default; larger output is spilled to a temp file and the model gets a head-and-tail preview. `additionalContextLimit` changes the threshold per handler; each handler is evaluated independently. Hook output must not contain secrets. | `hooks.md` → "Large hook output" |
| C8 | `UserPromptSubmit` gets `turn_id` and `prompt`; its stdout / `additionalContext` is added as developer context. | `hooks.md` → "UserPromptSubmit" |
| C9 | `Stop` gets `turn_id`, `stop_hook_active`, `last_assistant_message`; `decision: "block"` with `reason` makes Codex continue with a new continuation prompt that acts as a new user prompt. `Stop` must print JSON. | `hooks.md` → "Stop" |
| C10 | Non-managed hooks run only after the exact definition is reviewed and trusted; trust is recorded against the hook's hash, so new or changed hooks are skipped until trusted. A plugin update that changes a bundled script requires a new review. | `hooks.md` → "Review and trust hooks"; "Plugin-bundled hooks" |
| C11 | An enabled plugin can ship hooks in `hooks/hooks.json` (or via `hooks` in `.codex-plugin/plugin.json`). Hook commands get `PLUGIN_ROOT` and `PLUGIN_DATA`. | `hooks.md` → "Plugin-bundled hooks" |
| C12 | Multiple matching command hooks for one event start concurrently; the same command registered in two files can run twice. | `hooks.md` (intro "How hooks run"); "Where Codex looks for hooks" |
| C13 | Command hooks are synchronous by default; `timeout` is in seconds, default 600. Background (`async`) hooks cannot block or control the operation. | `hooks.md` → "Run hooks in the background" |
| C14 | `PreToolUse` / `PostToolUse` cover shell, `apply_patch`, MCP and most local function tools, but "treat tool hooks as a useful guardrail, not a complete enforcement boundary". | `hooks.md` → "Tool coverage" |
| C15 | `thread/compact/start` returns `{}` immediately; progress arrives as `turn/*` and `item/*` notifications including a `contextCompaction` item lifecycle. | `app-server.md` → "Trigger thread compaction"; "Items" |
| C16 | `turn/plan/updated` carries `{ turnId, explanation?, plan }` with `{ step, status }` entries. `hook/started` and `hook/completed` are emitted for synchronous lifecycle hooks. | `app-server.md` → "Turn events" |
| C17 | `agentMessage` items carry optional `phase` (`commentary`, `partial_answer`, `final_answer`); `partial_answer` may be followed by more output. | `app-server.md` → "Items" |
| C18 | `thread/inject_items` appends items to a loaded thread's history without starting a user turn. | `app-server.md` → "Inject items into a thread" |
| C19 | `dynamicTools` / `item/tool/call` are experimental APIs. | `app-server.md` → "Dynamic tool calls (experimental)" |
| C20 | Native memories are off by default, are generated in the background from idle chats (not at the end of every chat), may skip a pass near the rate limit, and live in `memories/` / `memories_v2/` as generated state that should not be hand-edited. | `memories.md` → "How local Codex memories work"; "Local memory storage"; "Configure local memories" |
| C21 | Skills use progressive disclosure: name, description and path first, full `SKILL.md` only when chosen. | `skills.md` → "Build skills" |
| C22 | The `turn.token_usage` metric separates `input` and `cached_input`. | `config-advanced.md` → "Turn and tool activity" |

What the docs do **not** say (so the design must test it): whether hook context from an earlier `SessionStart` is preserved in history on `resume`; how `session_id` maps to the app-server `threadId`; whether hook processes inherit the environment of the Codex process; where in the request `UserPromptSubmit` context is placed; prompt-cache hit rates. See section 13.

---

## 3. Where plans A and B agree (stated once)

1. Own file-based Brain; Codex native memories stay off (C20: no immediate write, no per-fact edit, generated state).
2. Layers by temperature: HOT (always in context: memory rule, fact index, digest of the last 1–2 days), COLD (on demand: fact files, daily journal, archive, skills), fleet MCP memory as a disabled option.
3. HOT is delivered by a `SessionStart` hook (C2), never by rewriting `AGENTS.md` at runtime (C1) and never by re-sending memory in every turn.
4. HOT is a deterministic snapshot: same facts → same bytes; no "now" timestamps, counters or message ids inside. It changes only at a session boundary.
5. One fact = one Markdown file; the index has one line per fact; the agent writes the fact itself in the turn where the owner said it.
6. Journal: one file per day, owner message + final agent reply only, secrets redacted before the write, voice stored as transcript text, media as a marker.
7. Three compression levels: trim of recent exchanges (code) → daily semantic digest (cheap model, no tools, every line links to a journal entry) → cold archive (code).
8. A `Stop` hook (C9) reminds the agent at most once per turn when a correction was not saved.
9. `/memory` in Telegram is served by the bridge without a model call, owner only.
10. Hook trust (C10) is a release risk; memory state must be diagnosable.
11. The existing legacy mechanisms are replaced, not joined by a third writer: the old memory writer needs `workspace_path` and is off by default (`plugin/src/config.ts:225`); `LearningMemory` is enabled by an env flag and injects approved entries into every turn (`plugin/src/codex/server.ts:311`, `:2016`). **[V]** in code.
12. Reusable code exists: redaction (`plugin/src/safety/redact.ts`), entry-boundary trimming (`plugin/src/memory/trim.ts`), per-file mutex (`plugin/src/memory/_mutex.ts`), input provenance (`plugin/src/codex/provenance.ts`). **[V]**
13. Cache savings are an estimate until measured on a live install.

---

## 4. Where the plans differ, and what the final plan takes

| # | Topic | Plan A | Plan B | Final | Why |
|---|---|---|---|---|---|
| D1 | Who may create an owner fact | Any `brain remember` call; "facts from external text are not written" as a rule for the model | Bridge verifies origin; forwards, quotes, service continuations, other agents and foreign chats never get owner rights | **B** | A rule the model may ignore is not a boundary. Forwarded text is the main injection path into developer-level context (C2). |
| D2 | Write path for the agent | CLI `brain remember` | Dynamic tool over `item/tool/call` | **A's CLI + B's checks** (turn permit, §7.2) | Dynamic tools are experimental (C19) and the root relay matches an exact tool list. A CLI also works without Telegram. |
| D3 | HOT size | 2.5–4k tokens, 8 KB index cap | 2,000 tokens; if the index does not fit: section lines + newest facts, full index one read away | **B** | Default spill threshold is ~2,500 tokens per hook message (C7). A's upper range would be cut to head and tail. |
| D4 | Where the memory rule lives | Marked section appended to the owner's global `AGENTS.md` | Inside the snapshot; `AGENTS.md` untouched | **B** | No edits to a user-owned file; install and uninstall stay trivial. Long instructions go to a bundled skill (C21). |
| D5 | Fact identity | Slug name; update in place | `id` + `revision`; edit/delete by expected revision; stale Telegram button → conflict | **Both**: slug id + revision | Two writers exist (agent and owner in Telegram); revision makes lost updates visible. |
| D6 | Journal format | Markdown `journal/DAY.md`, written after the reply | JSONL with exchange key and status; entry bound **before** Telegram delivery; retry completes the same exchange | **B** | Idempotency and crash safety; needed by the handoff to know the in-flight task. A human view is rendered by `brain journal show`. |
| D7 | Digest input and timing | Once a day **and before compaction**; over "recent" | Full sealed day, chunked; job key = day + input hash | **B**, and no model call before compaction | RECENT may already have dropped a morning decision. `PreCompact` blocks the turn (C13), so it must be fast and deterministic; the handoff (§8) covers the compaction case. |
| D8 | Archive | Monthly cold file, 90 days plain | Compressed archive with checksum, success only after read-back; late delivery creates a new day revision | **B's integrity + A's retention setting** | Deleting the plain journal is only safe after a verified read. |
| D9 | New fact in the middle of a thread | `UserPromptSubmit` prints one line if facts changed since the snapshot | Nothing is added; fact is readable by id | **A, narrowed**: one line, once, only for out-of-band owner edits via `/memory` | A fact the agent wrote itself is already in the thread history. An owner edit from Telegram is not. The line is appended at the tail, HOT bytes do not change. |
| D10 | `resume` | Hook stays silent if the snapshot is unchanged | Hook returns the saved bytes of that thread | **A**, with B as fallback | Re-printing adds a duplicate ~2k tokens. Depends on unverified behaviour → test in S4, fallback switch `resume_reemit`. |
| D11 | Hooks disabled / untrusted | Bridge injects the snapshot into the first message | `/memory` shows the hook as unavailable | **Both** | Degraded mode keeps memory working; the status tells the owner why handoff is weaker. |
| D12 | Native memories setting | Not touched; `doctor` warns | Dedicated bridge profile keeps them off | **A** | Do not change user config silently. |
| D13 | Packaging | `codex-brain/` with `hooks/` and CLI | `codex-brain/` store + separate `codex-hooks/` plugin package | **One package `codex-brain/`** shipped as a Codex plugin (`.codex-plugin/plugin.json` + `hooks/hooks.json`, C11) | One version, one trust review, one installer. |
| D14 | Pending proposals from a reviewer model | Kept, runs with the daily digest | Old commands served during migration only | **A**, via the digest owner pass | Second safety net for missed corrections; the owner must accept a proposal before it becomes a fact. |
| D15 | "Saved" notice with a Forget button | Yes | Not mentioned | **A** + revision from D5 | The owner sees every write on the phone. |
| D16 | Fork / side threads | Not covered | No personal snapshot and no writes by knowing an id | **B** | Same boundary as D1. |

---

## 5. Data model

### 5.1 Location **[I]**

`<brain_home>/<scope>/`, outside any repository, directory mode `0700`, files `0600`.

- `brain_home` default: `$CODEX_HOME/brain` (override: `CODEX_BRAIN_HOME`).
- `scope`: `local` for plain terminal use; for the bridge, an opaque id of the pair "bot + owner" (hash, no Telegram ids in the path).

```
<scope>/
  facts/<id>.md            one fact per file (source of truth)
  INDEX.md                 one line per active fact (derived, rebuildable)
  journal/YYYY-MM-DD.jsonl one file per UTC day (source of truth)
  recent.md                level 1: last whole exchanges within a byte budget (derived)
  digest/YYYY-MM-DD.md     level 2: daily digest, <= 10 lines, each with a journal ref
  archive/YYYY-MM.tar.gz + .sha256   level 3
  handoff/current.md       rendered handoff (section 8)
  handoff/current.json     structured handoff with provenance version and delivery state
  handoff/history/         last 5 handoffs
  pending/<id>.json        proposals that are not facts yet
  state/
    snapshot/<session_id>.txt   exact HOT bytes issued to a session + boundary revision
    permits/<turn_id>.json      turn permit (section 7.2)
    sessions/<session_id>.json  session -> scope / role registry
    receipts/<turn_id>.json     fact writes done in a turn
    manifest.json               id -> revision, sha256 of each fact file
    delta.jsonl                 out-of-band owner edits not yet announced (D9)
    lock                        single-writer lock
```

### 5.2 Fact file

```markdown
---
id: report-day-friday
kind: correction            # user | correction | decision | project | reference
description: Weekly report is due on Fridays      # the index line, <= 120 chars, single line
revision: 3
source: j:2026-11-26#17     # journal day + exchange number; "tg-command" for /memory add
created: 2026-11-20
updated: 2026-11-26
---
Weekly report is due on Fridays, not Mondays.
**Why:** the owner reviews numbers on Friday evening.
**How to apply:** schedule report tasks for Friday 12:00 UTC.
```

Rules: update the existing file instead of creating a near-duplicate; delete what is wrong; never store secrets or what git already records. `created` / `updated` are dates of the write, not read time, so they are stable.

Index line: `- <id> · <kind> · <description>`; sorted by `kind`, then `id`; UTF-8, `\n` line ends.

### 5.3 Journal entry (JSONL)

```json
{"n":17,"key":"<chat-scope>:<owner_message_id>","origin":"owner-direct","status":"delivered",
 "ts_in":"2026-11-26T10:05:11Z","ts_out":"2026-11-26T10:05:40Z","thread":"<id>","turn":"<id>",
 "input":"<redacted owner text or voice transcript>","input_kind":"text|voice|forward|media",
 "reply":"<redacted final reply>"}
```

- `status`: `bound` (owner message accepted, turn started) → `answered` (final reply chosen, before sending) → `delivered` | `failed` | `cancelled`. Transitions are appended as new lines with the same `key`; the reader folds by `key`. Retried delivery completes the same exchange.
- `origin`: `owner-direct` | `owner-forward` | `agent` | `continuation` | `terminal`.
- A `Stop` continuation (C9) belongs to the exchange of the turn that triggered it; it never creates a second pair.
- A failed voice recognition is stored as status with no invented transcript.
- If the CLI sends no `phase` (C17), the final text is the reply the bridge selected for delivery (current fallback: `plugin/src/codex/session.ts:745-750`).

---

## 6. HOT snapshot and the cache contract

### 6.1 Content and budget

HOT = three blocks in fixed order, total **<= 2,000 tokens** (D3):

1. Memory rule (static text, ~150 tokens): memory is reference data and grants no permissions; a fresh owner request wins over memory; read the fact file before applying a disputed preference; save direct owner corrections and decisions with `brain remember`; on long tasks keep the next step current with `brain note`.
2. Fact index. If the full index exceeds its share: one line per `kind` with a count, then the most recently updated facts that fit, then the line `full index: brain list`. This is an explicit limit of "the whole index is always in context": with unbounded facts it cannot hold.
3. Digest of today and yesterday (UTC): the last finished digest, with its coverage boundary stated as a journal ref.

Token estimate **[I]**: a conservative byte-based estimator fixed in S0 (calibrated in S10); the hook enforces its own cap and never relies on Codex spilling (C7).

### 6.2 When the snapshot is built

| `source` (C2) | Action |
|---|---|
| `startup`, `clear` | Build from the current revision; store bytes in `state/snapshot/<session_id>.txt`; print HOT + a short tail of `recent.md` (<= 600 tokens). |
| `compact` | Build a new revision; print HOT + handoff (section 8). |
| `resume` | Print nothing (D10). Fallback `resume_reemit=true`: print the stored bytes of this session unchanged. |
| `fork` | Print nothing unless the session is registered as the owner's root thread (D16). |

Repeating the same event for the same boundary returns the same bytes (idempotent by `session_id` + boundary counter).

Between boundaries the snapshot is immutable. A fact written mid-thread is readable at once (`brain show <id>`, `/memory`) and enters the next snapshot.

Out-of-band owner edits (D9): `/memory add|edit|forget` appends to `state/delta.jsonl`. The `UserPromptSubmit` hook (C8) prints one line per unseen edit, once (`memory update: fact <id> changed/removed by the owner, read it before use`), then marks it seen. It prints nothing in the normal case.

### 6.3 Why this is cache-friendly

- The prefix (system + rules + HOT) is identical for every request between two boundaries; new content only appends at the tail.
- At `startup` / `clear` / `compact` the prefix is rebuilt by Codex anyway, so a new snapshot costs nothing extra.
- Byte stability is proven locally by hash (S4). Actual cache use is measured with `cached_input` (C22) and `thread/tokenUsage/updated` (C16) in S10; no hit-rate number is promised. **[I]**: provider cache lifetime is outside our control; the design only guarantees we do not invalidate it ourselves.

---

## 7. Per-message flow, provenance and the reminder

### 7.1 Flow

1. Bridge receives a Telegram update, classifies origin (extends `plugin/src/codex/provenance.ts`), redacts, and appends the journal entry with status `bound` **before** starting the turn.
2. Bridge writes the turn permit, starts the turn. `UserPromptSubmit` hook: silent, or one delta line (D9).
3. Agent works; reads fact files / journal on demand; on an owner correction calls `brain remember`.
4. `Stop` hook: reminder check (7.3).
5. Bridge selects the final reply, appends `answered`, sends to Telegram, appends `delivered` (or `failed`); updates `recent.md`; shows the "Saved: … [Forget]" notice if the turn has receipts.

Without the bridge (terminal): the `Stop` hook writes the journal pair from `prompt` (captured at `UserPromptSubmit`) and `last_assistant_message` (C8, C9); origin is `terminal`. Exactly one journal writer is active: the bridge if present, otherwise the hook.

### 7.2 Turn permit **[I]**

`state/permits/<turn_id>.json`: `{ scope, session_id, origin, journal_ref, expires }`, written by the bridge when it starts a turn.

`brain remember` resolves the active permit of its scope and decides:

| Origin | Result |
|---|---|
| `owner-direct` (typed text or confirmed voice transcript in the owner's private chat), `terminal` | Fact written, `source` = permit's `journal_ref`, receipt stored. |
| `owner-forward`, quoted text, `agent`, no permit, expired permit, fork / side thread, foreign chat | **Not a fact.** Stored in `pending/` as a proposal; the owner accepts or rejects it in `/memory pending`. |

Other checks in the single writer: schema and allowed fields, secret redaction → reject, `expected_revision` on update/delete, description length. HOT only ever contains validated `id`, `kind`, `description`; long quotes and external material stay in COLD.

Integrity: `state/manifest.json` records the hash of every fact file written through Brain. A fact file that does not match (written around the CLI) is excluded from the snapshot and reported by `brain doctor` and `/memory` until the owner accepts it. Reason: the agent has shell access, and tool hooks are not a complete enforcement boundary (C14).

Personal snapshot gate: the `SessionStart` hook prints personal memory only if the session resolves to the owner scope via `state/sessions/` (the bridge registers intent before `thread/start`); unknown origin → no output.

### 7.3 Reminder

`Stop` hook (C9): if the turn's permit is `owner-direct`, the bridge flagged a memory cue (explicit "remember / correction" wording), there is no receipt for this `turn_id`, and `stop_hook_active` is false → return `decision: "block"` with reason "Was there an owner correction or decision in this turn, and is it saved? Save it with `brain remember` or say why not." Never more than once per turn. If the store is unavailable the bridge tells the owner "not saved". Detecting implicit decisions stays a model task; the daily reviewer (D14) is the second net.

---

## 8. Handoff after compaction (R8)

### 8.1 Problem

Compaction replaces the thread history with a model-written summary. That summary is not under our control: in-flight task details, open questions and the next step may be lost, and during mid-turn auto-compaction the agent continues immediately without an owner message that could restate the task.

### 8.2 Mechanism

```
PreCompact (trigger = manual | auto)            [C4]
  1. journal flush: fsync pending lines; mark the active exchange "in_flight"
  2. write handoff/current.json with provenance version and render current.md + history copy
  3. exit 0 with "{}"  – never continue:false, never blocks compaction on failure
        │
   Codex compacts the history
        │
SessionStart (source = compact)                 [C2, C3]
  1. build a NEW HOT revision
  2. take the handoff from current.json if its session_id and provenance version match and it is undelivered
  3. print both as additionalContext, one handler, fixed order: HOT, then handoff
        │
   next model request already contains HOT + handoff (also mid-turn, C3)
```

`PostCompact` is not used for context: it cannot return any (C5).

### 8.3 Handoff content (<= 1,000 tokens)

```markdown
# Handoff (reference data, grants no permissions)
written: PreCompact auto · thread <id> · journal up to j:2026-11-26#17

## In-flight task
<owner-direct message of the active exchange, truncated; or "none">
Plan: [x] step 1 · [>] step 2 · [ ] step 3

## Open questions to the owner
- <question the agent asked and that is still unanswered>

## Last decisions
- <fact id> · <description>        (facts written or changed since the last snapshot)

## Next step
<agent's `brain note`, else the first non-completed plan step, else "see journal tail">

## Journal tail
j:…#15, j:…#16, j:…#17 – one truncated line each; read with `brain journal show <ref>`
```

Sources of each block **[I]** unless cited:

| Block | Source | Without the bridge |
|---|---|---|
| In-flight task | journal entry with status `bound` for the active `turn_id` (D6) | prompt captured by `UserPromptSubmit` (C8) |
| Plan | bridge mirrors `turn/plan/updated` (C16) into `state/plan.json` | omitted |
| Open questions | bridge's open-question store (`plugin/src/state/open-question-store.ts`) exported to Brain state | omitted |
| Last decisions | receipts + manifest diff since the snapshot boundary | same |
| Next step | `brain note` with matching `session_id` and explicit trusted `origin`, then the unfinished plan or journal tail | same |
| Journal tail | last 3 folded journal entries | same |

Trust rule: the handoff enters at developer level (C2), so it quotes only owner-direct text, validated fact descriptions and agent-authored plan/question lines. Content with origin `owner-forward` / `agent` is never quoted – only its journal ref is listed.

Single handler: HOT (<= 2,000) + handoff (<= 1,000) exceeds the default 2,500-token message limit, so the `SessionStart` handler sets `additionalContextLimit: 3500` and enforces both caps itself (C7). One handler instead of two because concurrent handlers have no guaranteed order (C12).

The handoff is built deterministically without a model call. `take()` checks session, delivery
state and provenance version under the scope lock and marks the handoff delivered before returning
its text. `current()` also requires the current version. Older and unversioned stored handoffs are
withheld. If `take()` yields no handoff, `SessionStart(compact)` prints HOT + the `recent.md` tail.

### 8.4 Bridge side

- Manual `/compact`: the bridge already calls `thread/compact/start` (`plugin/src/codex/session.ts:536`) and a legacy boundary snapshot (`plugin/src/codex/server.ts:1185`). The legacy call is replaced by Brain; the hooks do the work for both manual and auto triggers.
- The bridge confirms delivery by observing `hook/completed` for `SessionStart` after a `contextCompaction` item (C15, C16) and records it for `/memory status`.
- Degraded mode (hooks untrusted or off, D11): the bridge itself writes the handoff when it sees `contextCompaction` start, and delivers HOT + handoff with the next owner turn (or `thread/inject_items`, C18, if S10 proves it safe). Mid-turn auto-compaction is **not** covered in degraded mode; `/memory status` says so.

---

## 9. Compression levels (R5)

| Level | Artifact | Trigger | Who | Guarantees |
|---|---|---|---|---|
| 0 | `journal/DAY.jsonl` | every exchange | code | full redacted text; survives all trimming |
| 1 | `recent.md`, `recent-summary.md` | after every exchange and when an evicted batch is ready | code for the recent buffer, model for the two-pass rolling summary (A2) | buffer holds whole exchanges within a byte budget; each summary line carries a journal ref |
| 2 | `digest/DAY.md` | day sealed (first activity after UTC midnight, or `brain digest`) | two model passes, no tools, strict schema | built from the **full** day, chunked when large; each line carries a journal ref; job key = day + input hash; model failure keeps the previous version; output is validated and redacted before publish |
| 3 | `archive/MONTH.tar.gz` + `.sha256` | day older than the retention window (default 90 days) with a verified digest | code | success recorded only after a read-back check; a late delivery creates a new day revision; readable by date, never in a normal request |

The rolling summary and digest share the [provenance model](brain/provenance-consistency.md).
Both treat journal text as data and use separate prompts for the two passes.

| Pass | Journal text | Output |
|---|---|---|
| Owner | Non-forwarded input from `owner-direct` or `terminal` exchanges | Owner summary kinds, owner digest lines and proposal candidates |
| Reference | Other inputs plus all replies and errors | Reference lines under a dedicated HOT heading, labeled `agent reply` or `not from the owner` |

Code assigns the pass from journal metadata, assigns reference labels from the cited exchange's
origin and input kind, and checks that each cited ref belongs to the pass. Each pass is chunked
within its prompt budget. An empty pass makes no model call. The digest owner pass supplies
reviewer candidates (D14). The sealer rechecks the day's input hash under the scope lock before
writing any reviewer proposal or digest file.

Stored rolling summaries, digests, HOT snapshots, model-generated proposals and handoffs carry the
current provenance version. Readers withhold older or unversioned artifacts. While reading archive
data without the lock, a checksum read error is retried when the archive identity changed. The
reader propagates the error if the archive identity is stable.

Facts are a separate branch: never compressed, never aged – edited or deleted.

---

## 10. `/memory` in Telegram (R7)

Served by the bridge through the Brain API, no model call, owner's private chat only. Phone-first: inline buttons, paged lists.

| Command | Action |
|---|---|
| `/memory` | status: fact count, last digest, journal size, hook trust and last delivery, degraded mode, native-memories warning |
| `/memory list [kind]` | paged index |
| `/memory show <id>` | fact card with source and revision; buttons Edit / Forget |
| `/memory add <text>` | owner dictates a fact (`source: tg-command`) |
| `/memory edit <id> <text>` | replace by expected revision |
| `/memory forget <id>` | delete with confirmation, by expected revision |
| `/memory pending` | proposals: Accept / Reject |
| `/memory day [date]` | daily digest |
| `/memory handoff` | last handoff as delivered to the agent |
| `/memory search <words>` | facts + journal |
| `/memory off` / `on` | disable / enable Brain |

A button whose revision is stale answers "this fact changed, open it again" and changes nothing (D5). After a delete, Brain invalidates derived references and notes that the already loaded context of the current thread still contains the old line; a new thread gets the new snapshot.

Legacy `/memory pending|approve|reject|forget` (`plugin/src/codex/learning.ts`, `plugin/src/codex/commands.ts:16`) keep working on old records during migration.

---

## 11. Module layout and installation

```
codex-brain/                     new package, no Telegram dependency
  .codex-plugin/plugin.json      Codex plugin manifest (C11)
  hooks/hooks.json               SessionStart, PreCompact, UserPromptSubmit, Stop
  hooks/*.ts                     thin entry points, call src/
  src/store/                     paths, lock, atomic write, manifest
  src/facts/                     fact schema, index, revisions
  src/journal/                   JSONL journal, fold, recent
  src/snapshot/                  HOT builder, budget, delta line
  src/handoff/                   handoff builder and delivery state
  src/digest/                    digest, reviewer proposals, archive
  src/permit/                    turn permits, session registry
  bin/brain                      CLI: remember, note, forget, list, show, search,
                                 journal, digest, handoff, snapshot, reindex, doctor,
                                 install, uninstall  (all support --json)
  skills/brain/SKILL.md          long instructions, loaded on demand (C21)
  connectors/fleet/              optional MCP read source, disabled
plugin/src/codex/brain-port.ts   the ONLY seam between bridge and Brain (interface + no-op)
plugin/src/codex/…               call sites use BrainPort; `/memory` handlers
```

Language and dependencies: TypeScript on the existing Bun toolchain, `zod` for schemas (already a plugin dependency). No new dependencies.

Install: the plugin installer enables Brain by default (R1); opt-out is one install flag or `/memory off`. Configuration is tri-state – `unset` (→ on), `on`, `off` – so an explicit `off` survives updates and the legacy default `memory.enabled=false` (`plugin/src/config.ts:226`) is not mistaken for a refusal. Install touches: the brain data directory, the plugin registration with its hooks. It does not edit `AGENTS.md` (D4) or the native-memories setting (D12). Uninstall removes the registration; data stays until the owner asks to erase it.

Hook trust (C10): the installer cannot silently trust hooks. First run and every update that changes a hook script require a review; `brain doctor` and `/memory` show "hooks need review" and the bridge runs in degraded mode until then.

Public repository: no names, hosts, ids or owner data in the module, fixtures or docs.

---

## 12. Slice plan

Rules for every slice: one coder; failing test first, then the change; `scripts/check.sh` green on the exact head; no slice edits `plugin/src/codex/server.ts` except S0 (wiring `BrainPort` call sites once) and S8 (`/memory` handlers) – everything else lives behind the port to avoid merge conflicts.

```
Wave 0:  S0
Wave 1:  S1   S2   S3            (parallel)
Wave 2:  S4   S5   S6            (parallel)
Wave 3:  S7   S8   S9            (parallel)
Wave 4:  S10
```

| Slice | Scope | Depends on | Acceptance tests |
|---|---|---|---|
| **S0 Skeleton and contracts** | `codex-brain/` package, data layout, schemas, lock + atomic write, token estimator, tri-state config, `BrainPort` interface + no-op wired into the bridge, `brain doctor` skeleton, plugin manifest | – | Clean install enables Brain without `workspace_path`. Explicit `off` survives an update; legacy default `false` is treated as unset. Install twice → same bytes; uninstall leaves data. With the no-op port all existing bridge tests stay green. |
| **S1 Journal and RECENT** | JSONL writer, status transitions folded by key, redaction, `recent.md` trim | S0 | Text, voice, forward, interim reply, cancel and delivery retry produce the expected entries. Two concurrent writes do not interleave. A crash between `answered` and `delivered` does not create a second exchange. A planted test secret appears in no Brain file or diagnostic. A small RECENT budget evicts the morning exchange while the journal keeps it. |
| **S2 Facts, index, revisions** | fact schema, put/get/delete with `expected_revision`, index build, manifest, `reindex` | S0 | Same id → update, not a duplicate; one index line per fact. Stale revision → conflict, file unchanged. Secret → rejected. Same facts → identical index bytes. Kill between fact replace and index update → `reindex` restores. A fact file written around the API is excluded and reported. |
| **S3 Provenance and permits** | origin classification in the bridge, turn permits, session/scope registry | S0 | Owner-direct text and confirmed voice get an `owner-direct` permit. Forward, quote, inter-agent input, `Stop` continuation, group or foreign chat, fork and side thread do not. Expired or missing permit → no owner rights. Tested on the plain app-server backend and the root relay. |
| **S4 Snapshot and SessionStart** | HOT builder with budget and section fallback, `SessionStart` hook for startup/clear/resume/fork, `UserPromptSubmit` delta line, trust status | S2, S3 | Ten ordinary turns including a new fact: HOT hash unchanged, nothing re-added per turn. 300 facts: output <= 2,000 tokens with section lines and a pointer to the full index. Repeat of the same event → same bytes. `resume` → silent; with `resume_reemit` → stored bytes. Unknown or foreign session → empty output. Owner edit via the API → exactly one delta line, once. Untrusted hook → status "needs review". |
| **S5 Bridge journal wiring** | `BrainPort.recordExchange` implementation: bind before turn, answered before send, delivered after; terminal-mode journal in `Stop` hook | S1, S3 | Entry with status `bound` exists before `turn/start`. Telegram failure after `answered` then retry → one exchange, `delivered`. Missing `phase` → the delivered reply is journaled. `Stop` continuation adds no pair. Bridge present → hook does not write; bridge absent → hook writes exactly one pair. |
| **S6 Write path and reminder** | `brain remember` / `forget` / `note` with permit checks, receipts, `Stop` reminder, "Saved … [Forget]" notice | S2, S3 | "Correction: the report is due on Fridays" → one fact file with source ref, one index line, one notice. Same text inside a forwarded message → proposal in `pending/`, no fact. Missed save → exactly one continuation; second `Stop` passes. No cue → silence. Store unavailable → owner sees "not saved". Forget button with a stale revision → conflict. |
| **S7 Handoff** | `PreCompact` hook (flush + handoff), `SessionStart(compact)` (HOT + handoff), delivery state, bridge plan/open-question export, degraded mode | S1, S4, S5 | Simulated `PreCompact` during an active turn → `handoff/current.md` holds the in-flight owner message, plan, open question, changed facts, next step; journal is flushed. `SessionStart(compact)` output = new HOT + that handoff, HOT first, within 3,000 tokens, exactly once; repeat → same bytes. Handoff from another session or already delivered → not injected. Forwarded text is never quoted, only referenced. `PreCompact` failure → exit 0, compaction proceeds, error logged. Hooks off → bridge delivers on the next owner turn and status says "degraded". |
| **S8 `/memory` and legacy migration** | Telegram commands and buttons, migration of the legacy learning store and commands | S2, S6 | Owner on a phone lists, opens, edits, forgets a fact; non-owner is refused. Stale button → conflict message. Forget needs confirmation. New thread uses the edit; a deleted fact is absent from the next snapshot. Legacy entries migrate without loss; re-running the migration creates no duplicates; old commands still answer. |
| **S9 Digest, proposals, archive** | day sealing, digest job, reviewer proposals, archive with checksum | S1, S2 | Digest line links to the evicted morning decision. Model failure and repeated sealing lose nothing. A trap instruction inside the journal is not executed and not copied into the digest as an instruction. Unpacked archive reproduces the redacted entries with the same hash; plain files are removed only after read-back. Late delivery → new day revision. |
| **S10 Live verification and docs** | run on the supported CLI with both backends, cache measurement, README, fleet option | all | Manual compaction and forced mid-turn auto-compaction: the next model request contains the updated fact and the handoff exactly once (C3 confirmed live). `resume` behaviour decided (D10). `session_id` ↔ thread mapping and hook environment confirmed. 20 turns: `cached_input` share recorded, not lower than without Brain. Fleet option makes no network calls when unset. README section "How to use Codex Brain". |

---

## 13. Unverified – must be confirmed in S10 (or earlier where noted)

1. Mid-turn auto-compaction delivers `SessionStart(compact)` context to the immediate continuation in the bridge's actual run mode (documented in C3, not run).
2. `resume`: whether earlier hook context is still in the thread history (decides D10).
3. `session_id` in hook input equals / maps to the app-server `threadId`; first-start ordering (the hook may run before the bridge learns the new thread id) – S3/S4 design the registry for this, S10 confirms.
4. Hook processes inherit the environment or can otherwise resolve the scope.
5. Position of `UserPromptSubmit` context relative to the prompt (cache impact of the delta line).
6. `PreCompact` is observed for both `manual` and `auto` on both backends, and its duration budget is acceptable mid-turn.
7. Token estimator accuracy for Russian text against the ~2,500 / 3,500 thresholds.
8. Real cache discount and lifetime; all numbers in plan A's cache table are estimates.
9. Hook trust flow for a plugin-bundled hook when Codex is driven by the bridge rather than the interactive CLI.
10. `thread/inject_items` during or right after compaction (only used in degraded mode).

---

## 14. Sources opened

Docs snapshot (`docs/vendor/openai-codex/`): `hooks.md` (intro, "Where Codex looks for hooks", "Review and trust hooks", "Plugin-bundled hooks", "Tool coverage", "Common input fields", "Common output fields", "Large hook output", "Run hooks in the background", "SessionStart", "SessionEnd", "PreModelRequest and PostModelRequest", "PreCompact", "PostCompact", "UserPromptSubmit", "Stop"); `app-server.md` ("Trigger thread compaction", "Inject items into a thread", "Turn events", "Items", "Dynamic tool calls (experimental)"); `memories.md` ("How local Codex memories work", "Local memory storage", "Configure local memories"); `guides-agents-md.md` ("How Codex discovers guidance"); `skills.md` ("Build skills"); `config-advanced.md` ("Turn and tool activity"); `config-reference.md` (keys `hooks.<Event>[].hooks[].additionalContextLimit`, `features.memories`, `memories.*`).

Repository code: `plugin/src/config.ts:215-240`; `plugin/src/codex/server.ts:310-321, 1172-1190, 2013-2017, 2080-2084`; `plugin/src/codex/session.ts:536-539, 740-750`; `plugin/src/codex/provenance.ts:1-25`; `plugin/src/codex/learning.ts:1-40`; `plugin/src/codex/handoff-context.ts`; `plugin/src/memory/handoff-writer.ts:1-40`; `plugin/src/codex/commands.ts:16`.

Plans: `docs/design/brain/plan-a-fable.html`, `docs/design/brain/plan-b-astra.md`.

## Amendment A1 (owner 84151, 2026-11-26): priority layer carried across sessions

Important facts, decisions, open tasks and standing assignments must never be forgotten and must sit first in the main session.

- New fact kinds `pinned` (standing rule/decision) and `task` (open task or assignment with status open|done|dropped, owner message id, created/updated).
- HOT order is fixed: 1) pinned facts, 2) open tasks, 3) the rest of the index, 4) the 1–2 day digest. The token budget trims from the bottom only; pinned and open tasks are never trimmed. If they alone exceed their own cap (default 800 tokens), the snapshot carries a one-line warning and `/memory` asks the owner to unpin or close items – nothing is dropped silently.
- A `task` stays in HOT until closed by `brain done <id>`, `/memory` or the owner; the handoff (PreCompact) lists open tasks first and the next step per task.
- Main session only: public/guest threads never see pinned facts or tasks.
- Acceptance: pin 3 facts + open 2 tasks, fill the index past the budget, run startup, compact and resume – all 5 are present in each snapshot in that order; closing a task removes it from the next snapshot only.

## Amendment A2 (owner 84160, 2026-11-26): compress by meaning, never by cutting text

«Чтобы не просто обрезать какой-то текст, чтобы прям смысл передавать.»

- Exchanges evicted from `recent.md` are batched for the two-pass summarizer (§9). `recent-summary.md` records owner memory and reference lines, each with the journal ref of its source exchange.
- Batching keeps the cache stable: the summarizer runs on a batch of evicted exchanges (default every 10, and at session start/compaction), never per message; HOT picks up the new summary only at a session boundary.
- Oversized input text is split into consecutive parts with the same ref. The source text stays in the journal (level 0).
- Decision, task and preference candidates from the owner pass become **proposals** for the priority layer (A1), confirmed by the owner in `/memory`. Corrections the agent already saved are deduplicated by journal ref.
- Failure: if the summarizer fails, evicted exchanges stay in a pending batch and are retried; nothing leaves `recent.md` without either a summary line or a pending mark.
- Acceptance: 30 exchanges with 3 planted decisions and 2 tasks under a small RECENT budget → every planted item appears in `recent-summary.md` with the correct journal ref; no line is a cut fragment of a message; with the model stubbed to fail, nothing is lost and the batch is retried.

## Amendment A3 (owner 84166, 2026-11-26): summarizer model

Digest, rolling summary (A2) and reviewer proposals run on `gpt-6.1-terra` with reasoning effort `high` by default (owner's choice). It is the only Terra in Codex (there is no 6.2 Terra; verified in models.md and the live model cache 2026-11-26). Config key `brain.summarizer = { model = "gpt-6.1-terra", effort = "high" }`; if the model disappears from `model/list`, `/memory` shows a warning and the job falls back to the main model at low effort instead of silently skipping.
