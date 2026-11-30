# Codex: one session with steering, mandatory subagents, alternatives

Status: research, no product code. Date: 2026-11-30. Companion to
[`docs/design/single-session.md`](../design/single-session.md); section 6 lists what that
design should change.

## 0. Short answers

| Question | Answer |
|----------|--------|
| (a) Every new message goes into ONE session and is added to the running work | Yes, supported and documented: `turn/steer` with `expectedTurnId`. There is **no config key** that turns it on: steering is what the client does. The desktop app has a setting (steer or queue), the CLI uses Enter (steer) and Tab (queue). The bridge must do the same itself, which it mostly already does. |
| (b) A heavy task MUST start subagents | Codex has no "must delegate" switch. By default the model is told **not** to spawn unless the user, AGENTS.md or a skill asks. Three levers exist: the AGENTS.md rule (documented), a custom delegation-mode text in `config.toml` (`features.multi_agent_v2.multi_agent_mode_hint_text`, source only, undocumented), and hooks (documented) that push back when the rule is ignored. Together they make delegation the default; none makes it a hard guarantee. |
| (c) Ready features worth using | Hooks `Stop` / `PostToolUse` for enforcement (we already ship a hook dispatcher), `/goal` for work longer than one turn, custom agent files for cheap narrow subagents. Not worth using: `wake_on_agent_messages` (under development), `thread/queue/*` (experimental, undocumented), `codex mcp-server` (removed), cloud tasks (a separate session by design). |
| Upgrade | Nothing to upgrade to: `0.172.0` (2026-11-24) is the latest stable release. `0.173`/`0.174` exist only as alphas, and current `main` changes none of the feature flags this design depends on. |

## 1. Sources and marking

Every fact below carries one of:

- **[docs]** – read in the official documentation. Note: `developers.openai.com/codex/*` now
  answers `308` to `learn.chatgpt.com/docs/*`; the pages were read there as Markdown
  (`<page>.md`) on 2026-11-30.
- **[source]** – read in `openai/codex` at tag `rust-v0.172.0` (commit `3d86e43b`), paths under
  `codex-rs/`. Where `main` was compared, commit `069804e0` (2026-11-30).
- **[release]** – GitHub release notes of `openai/codex`, read through two fetch subagents
  (`github.com/openai/codex/releases` and the tag pages of 0.169.0–0.172.0); the tag list was
  also checked with `git ls-remote`.
- **[inferred]** – my conclusion from the above, not proven by a run.

Nothing here was run: `codex` itself is refused inside a job, so no behaviour was observed live.

Official pages opened (all under `https://learn.chatgpt.com/docs/`): `app-server.md`,
`agent-configuration/subagents.md`, `agent-configuration/agents-md.md`,
`config-file/config-reference.md`, `hooks.md`, `prompting.md`, `reference/settings.md`,
`long-running-work.md`, `non-interactive-mode.md`, `mcp-server.md`, `cloud.md`, `automations.md`,
`feature-maturity.md`, and the index `llms.txt`.

## 2. (a) Steering: every message into the one running turn

### 2.1 What the documentation says

- **[docs]** `app-server.md`, "Lifecycle overview": "**Steer an active turn**: Call `turn/steer`
  to append user input to the currently in-flight turn without creating a new turn."
- **[docs]** `app-server.md`, "Steer an active turn": "Include `expectedTurnId`; it must match the
  active turn id." / "The request fails if there is no active turn on the thread." / "`turn/steer`
  doesn't emit a new `turn/started` notification." / "`turn/steer` doesn't accept turn-level
  overrides (`model`, `cwd`, `sandboxPolicy`, or `outputSchema`)." The response is
  `{ "turnId": "turn_456" }`.
- **[docs]** `app-server.md`, "Interrupt a turn": `turn/interrupt { threadId, turnId }`; "On
  success, the turn finishes with `status: "interrupted"`."
- **[docs]** `prompting.md`, "Steering and queuing": "**Steer** adds the message to the current
  run. Use it to change direction, add a missing detail, or share new information." / "**Queue**
  saves the message for the next run."
- **[docs]** How the app does it, same section: "In the ChatGPT desktop app, choose the default
  under **Settings > General > Follow-up behavior**. Queued messages appear above the composer,
  where you can edit, reorder, send, or delete them." (`reference/settings.md`, "General", says
  the same.) How the CLI does it: "press Enter while Codex is working to steer the current turn, or
  press Tab to queue the message for the next turn."
- **[docs]** `long-running-work.md`, "Steer a running goal": "You can also send follow-up messages
  while the goal runs to add context or adjust constraints." The same page recommends, for the
  desktop app: "Use a side chat when you want a status recap or an explanation without
  interrupting the main chat." So the product's own answer to "ask something while it works" is a
  side chat; the owner rejected that model, and the bridge covers it with the status notice
  instead.

Not in the docs: when steered input is read, ordering of several steers, behaviour during
compaction or while subagents run, and any config key for auto-steer. The official config
reference has no `tui.*` or `features.*` key for follow-up behaviour **[docs]**; the config schema
has none either (`core/config.schema.json`: only the keybindings `queue` and
`edit_queued_message`) **[source]**. `features.steer` exists but is stage `Removed`
(`features/src/lib.rs:2186-2190`) **[source]**: steering is always on.

### 2.2 What the 0.172.0 source adds

- **Refusals [source]** (`core/src/session/turn_input.rs:999-1063`,
  `app-server/src/request_processors/turn_processor.rs:1121-1230`). `turn/steer` is refused when:
  - there is no active turn, or the active turn has an interrupt already requested
    → "no active turn to steer";
  - `expectedTurnId` is empty → "expectedTurnId must not be empty"; or does not match
    → "expected active turn id `X` but found `Y`";
  - the active task is a review or a manual compaction → "cannot steer a review turn" /
    "cannot steer a compact turn" (error data carries `activeTurnNotSteerable`);
  - the input is empty or over the input size limit; the server is draining; the thread is a
    `multi_agent_v2` subagent (clients cannot write to a child directly,
    `thread_input.rs:23-34`); the model provider policy rejects the thread.
- **Automatic compaction does not refuse a steer [inferred from source].** Only a task of kind
  `Compact` (the `thread/compact/start` turn) is non-steerable. Automatic compaction runs inline
  inside the regular turn (`core/src/session/turn.rs:436`, `:810`, `run_auto_compact`), so a steer
  sent meanwhile is accepted and read after it.
- **When it is read [source].** Steered input is put into the turn's pending input
  (`turn_input.rs:1101-1109`) and drained at the top of the sampling loop, between model requests
  (`turn.rs:556-566`); pending input keeps the turn alive (`turn.rs:726-737`). So it is read after
  the tool call in flight returns **[inferred]**. Each accepted input gets an acceptance order
  number (`turn_input.rs:1086`), so several steers should keep arrival order **[inferred]**.
- **Three waits end early on a steer [source]:** the v2 `wait_agent` ("The wait also ends early
  when new user input is steered into the active turn", `tools/handlers/multi_agents_spec.rs:306`),
  and the `sleep` tool ("The sleep ends early when new input arrives for the active turn",
  `tools/handlers/sleep.rs:51`; feature `sleep_tool`, stable, on by default). The v1 `wait_agent`
  does not (`multi_agents_spec.rs:293`). A long shell command is not interrupted by a steer.
- **A steered message passes the `UserPromptSubmit` hook [source]**
  (`core/src/hook_runtime.rs:709-729`, called from `turn.rs:1167`). A hook that blocks drops that
  message from the turn; a hook's `additionalContext` is attached to it. Our dispatcher handles
  this event (`codex-hooks/src/dispatch.ts:27`), so its rules apply to every steered message too.
- **`turn/start` on a busy thread is a steer [source], not documented.** The handler calls
  `start_or_steer_turn` (`turn_processor.rs:722-763`, `turn_input.rs:457-527`): with a regular
  turn active the input is steered in and the response carries the **existing** turn id, with no
  `turn/started`. During a review or manual compaction it fails with an internal error. If the old
  turn is being interrupted, it waits for it to finish and then starts a new one.
  Consequence for the bridge: a `turn/start` that races a still-active turn does not fail and does
  not queue, it merges. That is harmless for an owner message and **wrong for an untrusted one**
  (an inter-agent message would land inside the owner's turn). Keep explicit `turn/steer` with
  `expectedTurnId` for owner input, and never send `turn/start` for untrusted input unless the
  bridge knows the thread is idle; treat a response whose turn id equals the previous active id as
  "steered".
- **Subagents and steering [source].** A steer goes only to the root thread. Children keep
  running; the root learns of the new message when its `wait_agent` returns with a "steered"
  summary. `0.172.0` fixed one related loss **[release]**: "Interrupting a parent turn preserves
  queued replies from child agents for the next turn."
- **A server-side queue exists [source], experimental and undocumented:** `thread/queue/add`,
  `list`, `update`, `delete`, `reorder`, `start` and the `thread/queue/changed` notification
  (`app-server-protocol/src/protocol/common.rs:666-700`, `:2098`). The queue is durable and the
  next message starts by itself when the thread becomes idle, except after an interrupt
  (`ext/queue/src/service.rs:440-509`, `:588-605`). This is the machinery behind the app's "Queue"
  choice **[inferred]**. Not recommended for the bridge: it is absent from the official app-server
  page, and a queued message starts with default turn options, so the bridge would lose its
  per-turn settings (restricted turns, origin, Brain journaling).
- **`thread/inject_items` [docs]** (`app-server.md`, "Inject items into a thread"): "append
  prebuilt Responses API items to a loaded thread's prompt history without starting a user turn."
  A way to add context while idle without spending a turn. Not needed for the current design;
  whether it is accepted during an active turn was not checked.

## 3. (b) Making subagents the rule for heavy work

### 3.1 What decides whether the model delegates

- **[docs]** `agent-configuration/subagents.md`, "Availability": "Current Codex releases enable
  subagent workflows by default." and "Current local Codex releases delegate when you ask directly
  or when applicable `AGENTS.md` or skill instructions request it." Section "Triggering subagent
  workflows": "In practice, manual triggering means using direct instructions such as "spawn two
  agents," "delegate this work in parallel," or "use one agent per point.""
- **[docs]** Same page, on the hosted product: "At most intelligence levels, ask for delegation
  explicitly. With Ultra, ChatGPT can proactively delegate work when parallel agents would
  materially improve speed or quality."
- **[source]** This is one developer message, chosen per turn
  (`core/src/session/multi_agents.rs:83-139`, texts in
  `prompts/src/model_messages/multi_agent.rs:46-47`):
  - default: "Do not spawn sub-agents unless the user or applicable AGENTS.md/skill instructions
    explicitly ask for sub-agents, delegation, or parallel agent work.";
  - reasoning effort `ultra`: "Proactive multi-agent delegation is active. … If at any point you
    can parallelize work by delegating tasks to another agent …, you should do so … if it could
    save time or improve quality.";
  - **a configured text replaces both:** `features.multi_agent_v2.multi_agent_mode_hint_text`
    (cut to 400 tokens, `core/src/context/world_state/multi_agent_mode.rs:17`).
  The app-server field `multiAgentMode` is deprecated and ignored ("Use `effort: "ultra"` for
  proactive multi-agent behavior", `app-server-protocol/src/protocol/v2/turn.rs:304`).
- **[docs]** A good delegation prompt "should explain how to divide the work, whether Codex should
  wait for all agents before continuing, and what summary or output to return."
- **[docs]** Cost: "subagent workflows consume more tokens than comparable single-agent runs."
  Caution: "Be more careful with parallel write-heavy workflows, because agents editing code at
  once can create conflicts."

### 3.2 Config keys

Documented **[docs]** (`config-file/config-reference.md`; `subagents.md`, "Global settings"):

| Key | Meaning |
|-----|---------|
| `agents.enabled` | "Enable or disable multi-agent tools (default: true)." |
| `agents.max_concurrent_threads_per_session` | "Maximum number of spawned-agent threads that can be open concurrently, excluding the primary thread. When unset, Codex chooses the default." `agents.max_threads` is a legacy alias. |
| `agents.default_subagent_model`, `agents.default_subagent_reasoning_effort` | Defaults for spawned agents; an explicit spawn value wins. Unset: the child inherits the parent's model and effort. |
| `agents.interrupt_message` | "Record a model-visible message when an agent turn is interrupted (default: true)." |
| `agents.<name>.description`, `agents.<name>.config_file` | A named role and its TOML layer. Standalone agent files live in `~/.codex/agents/*.toml` or `.codex/agents/*.toml` and need `name`, `description`, `developer_instructions`. Built-in roles: `default`, `worker`, `explorer`. |
| `features.multi_agent` | "Enable multi-agent collaboration tools (`spawn_agent`, `send_input`, `resume_agent`, `wait_agent`, and `close_agent`) (stable; on by default)." This is the **v1** tool set. |
| `features.goals`, `goals.max_goal_token_budget` | "Enable persisted goals and automatic continuation (stable; on by default)." |
| `model_reasoning_effort` | "…such as `low`, `medium`, `high`, `xhigh`, `max`, or `ultra`. Available levels depend on the model and client." |

**`features.multi_agent_v2` is not in the official config reference [docs].** It exists only in
the source **[source]**: stage `Stable`, off by default (`features/src/lib.rs:1717-1722`); v1
`multi_agent` is stage `Deprecated`, on by default (`:1711-1716`). The value may be a boolean or a
table (`core/config.schema.json:1945-1953`, struct `features/src/feature_configs.rs:360-419`,
defaults `core/src/config/mod.rs:280-283`, `:2935-3017`):

| Key under `[features.multi_agent_v2]` | Default | Meaning |
|------|---------|---------|
| `enabled` | – | Turns v2 on (same as `multi_agent_v2 = true`). |
| `max_concurrent_threads_per_session` | 4 | Slots **including the root**: "up to N agents can be active at once, including you". If unset, `agents.max_concurrent_threads_per_session + 1` is used. |
| `multi_agent_mode_hint_text` | none | Replaces the "do not spawn unless asked" / "proactive" message. |
| `root_agent_usage_hint_text`, `subagent_usage_hint_text` | built-in | Replace the whole role description given to the root / to children. An empty string removes it. |
| `subagent_developer_instructions` | inherited | Developer instructions for children without a role. |
| `default_wait_timeout_ms` / `min_…` / `max_…` | 30 000 / 10 000 / 3 600 000 | `wait_agent` timeouts. |
| `wait_agent_enabled` | true | Exposes `wait_agent`. |
| `interrupt_at_item_boundary` | false | "Let a subagent finish its current output item while cancelling tools immediately." |
| `expose_spawn_agent_model_overrides` | false | Lets the model pick `model` / `reasoning_effort` per spawn. |

The v2 tools are `spawn_agent`, `send_message`, `followup_task`, `wait_agent`, `interrupt_agent`,
`list_agents` (`prompts/src/multi_agent_instructions.rs:13`) **[source]**. There is no
`close_agent`, `send_input` or `resume_agent` in v2.

### 3.3 How results come back, and the idle-parent gap

- **[docs]** "The main thread collects the subagent results into its final response." / "When many
  agents are running, Codex waits until all requested results are available, then returns a
  consolidated response." Events: thread item `collabToolCall` `{id, tool, status, senderThreadId,
  receiverThreadId?, newThreadId?, prompt?, agentStatus?}`; thread source kinds `subAgent`,
  `subAgentThreadSpawn` (`app-server.md`, "Items", "List threads").
- **[source]** A child's final answer is delivered to the parent's mailbox as a `FINAL_ANSWER`
  message with `trigger_turn = false` (`core/src/agent/control/completion.rs:101-126`). A parent
  that is inside a turn reads it on its next model request or when `wait_agent` returns. A parent
  that already **ended its turn is not woken**: an idle root starts a turn for mail only when the
  mail has `trigger_turn`, a durable sleep is pending, or the feature `wake_on_agent_messages` is
  on (`core/src/tasks/mod.rs:567-621`, `core/src/session/turn_input.rs:967-976`).
- **[source]** `wake_on_agent_messages` is stage `UnderDevelopment`, off by default, and unchanged
  on `main` (`features/src/lib.rs:1753-1757`). **[docs]** `feature-maturity.md`: "Under
  development – Not ready for use. – Don't use."
- **[docs]** Approvals: "Subagents inherit your current sandbox policy." In non-interactive flows
  "an action that needs new approval fails and Codex surfaces the error back to the parent
  workflow."

So the design's safety net (S3b) is confirmed as needed, and there is a better tool for it than a
synthetic message: the `Stop` hook (3.4).

### 3.4 Hooks that can enforce the rule

- **[docs]** `hooks.md`: events `SessionStart`, `SessionEnd`, `SubagentStart`, `PreToolUse`,
  `PermissionRequest`, `PostToolUse`, `PreModelRequest`, `PostModelRequest`, `PreCompact`,
  `PostCompact`, `UserPromptSubmit`, `SubagentStop`, `Stop`, `Interrupt`. Configured in
  `$CODEX_HOME/hooks.json`, `.codex/hooks.json` or `[hooks]` in `config.toml`. Default timeout 600
  seconds. "Subagent hooks use the parent session id."
- **[docs]** `Stop`: input has `turn_id`, `stop_hook_active`, `last_assistant_message`. "To keep
  Codex going, return `{"decision": "block", "reason": "…"}`" – "it tells Codex to continue and
  automatically creates a new continuation prompt that acts as a new user prompt, using your
  `reason` as that prompt text."
- **[docs]** `PostToolUse` and `UserPromptSubmit`: `hookSpecificOutput.additionalContext` "is added
  as extra developer context" (default limit about 2 500 tokens per hook, `additionalContextLimit`).
- **[docs]** `PreToolUse` can deny a call; its input has `tool_name`, `tool_input`, and for
  subagent calls `agent_id` / `agent_type` (`hooks/src/schema.rs:280-296` **[source]**: both are
  absent on the root thread).
- There is **no hook on elapsed time**: nothing fires "when a turn runs long". A nudge has to ride
  on `PostToolUse` (after every tool call) and compare the clock itself **[inferred]**.

What can be built from this, all inside the existing dispatcher (`codex-hooks/src/stop.ts`,
`post.ts`, `pre.ts`):

1. **`Stop` guard (replaces S3b).** When the root is about to end its turn while its children are
   still running and `stop_hook_active` is false: block with the reason «Субагенты ещё работают.
   Не завершай ход: вызови wait_agent с длинным таймаутом и после их ответа отчитайся владельцу.»
   The bridge already knows the live children of a turn (`plugin/src/codex/session.ts`
   `turn.children`); the hook needs that state from the bridge. The root then stays in one
   steerable turn until every child reports.
2. **`PostToolUse` nudge (soft).** When the root's turn is older than N minutes and no
   `spawn_agent` was seen in it: add context «Ход идёт дольше N минут без субагентов. По правилам
   длинную работу выполняет субагент: поручи остаток через spawn_agent и ответь владельцу.» Once
   per turn.
3. **`PreToolUse` gate (hard, optional).** Deny, on the root thread only (`agent_id` absent), the
   known long commands (full test suite, build, deploy) with the reason "run this in a subagent".
   This is the only lever that does not depend on the model agreeing. It is blunt; add it only if
   1 and 2 prove insufficient, and only for an explicit list of commands.

## 4. (c) Other ready features and alternatives

| Option | What it is | Verdict for the bridge |
|--------|-----------|------------------------|
| `/goal`, `thread/goal/set` | **[docs]** "Enable persisted goals and automatic continuation (stable; on by default)." `thread/goal/set { threadId, objective, status, tokenBudget }`; objective at most 4 000 characters; steerable by follow-up messages. | Use for owner tasks longer than one turn; the bridge already reads goals (`session.ts:396`). It keeps the one thread working across turns, which also closes the idle-parent gap for goal work. |
| Custom agent files | **[docs]** `~/.codex/agents/<name>.toml` with `name`, `description`, `developer_instructions`, optional `model`, `model_reasoning_effort`. | Worth adding: a cheaper `researcher` and a `worker` role so delegation does not multiply cost at the parent's effort. |
| `agents.default_subagent_model` / `…_reasoning_effort` | **[docs]** Defaults for every spawned agent. | Set once the owner picks the model; see 5.1. |
| Reasoning effort `ultra` | **[docs]/[source]** Turns on proactive delegation without any AGENTS.md text. | Not as the default: maximum reasoning on every chat message is slow and costly, and availability depends on model and account. The custom mode text gives the same instruction at any effort. |
| `thread/queue/*` | **[source]** Server-side durable queue, experimental, undocumented. | Do not adopt (2.2). |
| `wake_on_agent_messages` | **[source]** Under development. | Do not enable; use the `Stop` guard. |
| `send_message_to_user_async` | **[source]** Under development (`features/src/lib.rs:2203-2207`). | Do not enable; the bridge already delivers mid-turn commentary. |
| Scheduled task inside a chat | **[docs]** `automations.md`: "Schedule a task inside an existing chat when you want ChatGPT to return to that chat on a schedule." App feature. | Not reachable through app-server as far as the docs show; not checked in the source. |
| `codex exec resume` | **[docs]** `codex exec resume --last "…"` or `codex exec resume <SESSION_ID>`; `--json` gives `thread.started`, `turn.*`, `item.*`. One turn per process, no mid-run input. **[release]** 0.171.0: "`codex exec --remote <ADDR>` to start or resume noninteractive sessions on an existing app server." | A step back: no steering, no approvals stream. Keep app-server. |
| Codex SDK | **[docs]** app-server page: "If you are automating jobs or running Codex in CI, use the Codex SDK instead." The TypeScript SDK "spawns the CLI and exchanges JSONL events" with sequential `run()` calls (repository `sdk/typescript` README, read by a fetch subagent). | No steering; not for a chat bridge. |
| Codex as MCP server, Agents SDK | **[docs]** `mcp-server.md`: "The `codex mcp-server` command and the standalone `codex-mcp-server` binary have been removed." "Use the Codex app server…" | Gone. The bridge is already on the replacement. |
| Cloud tasks | **[docs]** `cloud.md`: tasks run in a hosted environment with a repository; "request follow-up changes" after review. | A separate hosted session per task: the opposite of "one session". Not for this. |

One caution from the same page **[docs]** (`mcp-server.md`): "The app-server command is
experimental and isn't supported for production workloads." The bridge depends on it by design;
pin the Codex version and re-run the bridge's protocol tests on every Codex update.

**Upgrade.** **[release]** Latest stable is `rust-v0.172.0` (2026-11-24); newer tags are alphas
only (`0.173.0-alpha.*`, `0.174.0-alpha.1…9`, the newest dated 27 Nov), without release notes.
**[source]** Between `0.172.0` and `main` the stages of `multi_agent`, `multi_agent_v2`,
`wake_on_agent_messages`, `send_message_to_user_async`, `goals` did not change. Recommendation:
stay on `0.172.0`. Do not run an alpha for the owner's channel.

## 5. Recommendation for the bridge

### 5.1 `CODEX_HOME/config.toml`

TOML allows one definition of `multi_agent_v2`: the line `multi_agent_v2 = true` under
`[features]` must be **removed** and replaced by the table (a key defined both ways is a parse
error). The table form is covered by the upstream test `features/src/tests.rs:872-918`
**[source]**.

```toml
[features]
# multi_agent_v2 = true        <- remove this line
goals = true                   # default; listed to make the dependency visible

[features.multi_agent_v2]
enabled = true
max_concurrent_threads_per_session = 4   # slots including the root: 3 subagents at once
default_wait_timeout_ms = 300000         # 5 min; a steered owner message ends the wait at once
multi_agent_mode_hint_text = """
Delegation is required in this workspace. You are the owner's single chat session and must stay responsive.
Spawn a sub-agent (spawn_agent) without being asked when any of these holds: the work will take more than about two minutes or more than a few tool calls; it is research, a review, a long command, a build or a test run; a new unrelated task arrives while another is running.
Answer the owner yourself, briefly and at once; do short questions and one-step actions yourself.
While sub-agents run, do not end your turn: call wait_agent with a long timeout. New owner input interrupts the wait; answer it, then wait again.
Give each sub-agent a self-contained task, a completion criterion and a disjoint set of files. Check every result yourself before reporting it.
"""
```

- `multi_agent_mode_hint_text` is **[source]**-only: it is not in the official reference and may
  change without notice. `/doctor` should report when the installed Codex does not accept it.
- Not set on purpose: `wake_on_agent_messages`, `send_message_to_user_async`
  (under development), `root_agent_usage_hint_text` (it would replace the built-in description of
  the message format the model needs).
- Optional, after the owner picks a model: `[agents] default_subagent_model = "…"` and
  `default_subagent_reasoning_effort = "medium"` **[docs]**. Unset, every subagent runs on the
  parent's model and effort.

### 5.2 AGENTS.md text (agent Tyrande, Russian-speaking owner)

The mode text above is cut at 400 tokens and is undocumented; AGENTS.md is the documented channel
("delegate … when applicable `AGENTS.md` or skill instructions request it"). Both carry the same
rule. AGENTS.md is read "once per run", so a change needs a new thread or a bridge restart
**[docs]** (`agents-md.md`); the combined size limit is 32 KiB (`project_doc_max_bytes`).

```markdown
## Одна сессия и субагенты

У владельца один чат и одна моя сессия. Все его сообщения приходят сюда, в том числе пока я работаю.

**Когда я обязана поручить работу субагенту (`spawn_agent`), не спрашивая разрешения:**
- задача займёт больше двух минут или больше нескольких вызовов инструментов;
- это исследование, ревью, долгий запуск: тесты, сборка, деплой, большая выгрузка;
- пришла новая отдельная задача, пока идёт другая.

Короткий вопрос и действие в один шаг я делаю сама.

**Как я поручаю:**
- одна узкая задача на субагента: что сделать, критерий готовности, какие файлы можно менять;
- два субагента никогда не правят одни и те же файлы;
- одновременно не больше трёх субагентов;
- для проверки своей работы беру субагента со свежим контекстом (`fork_turns="none"`).

**Пока субагенты работают:**
- сразу отвечаю владельцу одной фразой: что поручила и кому;
- ход не завершаю, жду через `wait_agent` с длинным таймаутом;
- новое сообщение владельца прерывает ожидание: отвечаю на него сразу строкой «Ответ в чате: …»
  и возвращаюсь к ожиданию;
- вопрос «как дела?» – отвечаю по `list_agents`, не дожидаясь конца работы;
- уточнение для работающего субагента передаю через `send_message`, новую задачу тому же
  субагенту – через `followup_task`, отмену – через `interrupt_agent`.

**Когда субагент закончил:** проверяю результат сама, затем отчитываюсь владельцу простыми
словами. Чужой вывод без проверки не пересказываю.
```

This replaces the "Subagents" and "Side thread" paragraphs of `examples/AGENTS.example.md:70-83`
(the example file is in English and first person; translate when editing it).

### 5.3 App-server calls

1. `initialize` with `capabilities.experimentalApi: true` (already so, `plugin/src/codex/rpc.ts:80`).
2. Owner message, thread idle: `turn/start { threadId, input, … }`. Remember the returned turn id.
3. Owner message, turn active: `turn/steer { threadId, input, expectedTurnId, clientUserMessageId }`.
   On success nothing else happens until the model reads it; arm the 20-second status timer of
   the design.
4. Steer refused:
   - "no active turn to steer" or the turn-id mismatch → the turn has ended: send `turn/start`;
   - "cannot steer a compact turn" / "cannot steer a review turn" → keep the message in the
     bridge queue, send the status notice, start it on `turn/completed`;
   - any other error → queue and notice, as today.
5. `turn/start` response whose turn id equals the turn the bridge believed active: treat as
   steered (2.2). Never send `turn/start` for an inter-agent message while a turn may be active.
6. `/stop`: `turn/interrupt { threadId, turnId }`. Child replies that were queued survive into the
   next turn on 0.172.0 **[release]**.
7. Long owner task: `thread/goal/set { threadId, objective, status: "active", tokenBudget }`
   (the existing `/goal` path).
8. Hooks (5.4) need nothing from app-server: they are command hooks in `CODEX_HOME/hooks.json`.

### 5.4 Hook work, in order

1. `Stop` guard of 3.4 (replaces slice S3b). Test first: a turn with a live child and
   `stop_hook_active: false` yields `decision: "block"`; with `stop_hook_active: true`, or with no
   live child, the hook lets the turn end.
2. `PostToolUse` nudge of 3.4, once per turn. Test first: the nudge appears once after the
   threshold and never when `spawn_agent` already ran in that turn.
3. Check `codex-hooks/src/prompt.ts` against steered input: `UserPromptSubmit` now fires for every
   message steered in, with the turn's existing `turn_id`. A rule written for "the first message of
   a turn" would misfire or block a steer.
4. `PreToolUse` gate only if 1–3 are not enough.

## 6. Corrections to `docs/design/single-session.md`

| # | Where | Design says | Correct |
|---|-------|-------------|---------|
| 1 | §0, §6 "installed Codex **[?]**" | Version unknown. | The brief for this research states the host runs codex-cli 0.172.0 with `[features] multi_agent_v2 = true`. 0.172.0 is also the latest stable **[release]**. S0's first two commands are answered. |
| 2 | §3.1 "Subagents" | The rule "not to spawn unless … explicitly ask" is cited from `multi_agents_spec.rs:738`. | That line is the **v1** tool description. On v2 the rule is a separate developer message (`prompts/src/model_messages/multi_agent.rs:46`) and it is **configurable**: `features.multi_agent_v2.multi_agent_mode_hint_text`, or effort `ultra`. The docs confirm the default behaviour. |
| 3 | §3.3 layer 2, S3 | Delegation rests on the AGENTS.md rule alone; "No bridge logic". | Add the mode text in `config.toml` (5.1) and the `Stop` / `PostToolUse` hooks (5.4). S3 gains hook work in `codex-hooks/`. |
| 4 | §3.1 "Steering" | Three refusal causes. | Also refused: an interrupt already requested, empty or oversized input, a draining server, a v2 subagent thread, a provider-policy conflict (2.2). The bridge's fallback (queue + notice) already covers them; the S2 fake should include "interrupt requested". |
| 5 | §3.3 layer 3, §5 "Compaction window" | Compaction refuses steers. | Only the manual `thread/compact/start` turn does. Automatic compaction runs inside the regular turn and accepts a steer **[inferred]**. The window is narrower than the design assumes. |
| 6 | §2.1, §5 "Concurrent Telegram updates" | A late `turn/start` simply starts the next turn. | `turn/start` on a busy thread is silently a steer and returns the active turn id (2.2). Add to S2 and S4: a test that an inter-agent message is never sent as `turn/start` while a turn is active, and that a `turn/start` answered with the old turn id is handled as a steer. |
| 7 | §3.2, S2b | Steer and hooks are treated separately. | Every steered message runs `UserPromptSubmit`. S2b (Brain) can bind the exchange there; and the existing prompt hook must be checked (5.4 item 3). |
| 8 | §3.4, S3b | Wake the idle root with a synthetic queued message. | Confirmed that nothing wakes it (`completion.rs:116`, `tasks/mod.rs:604`). Prefer the `Stop` guard, which prevents the idle state; keep the synthetic message only for a child that outlives an interrupted turn. |
| 9 | S3 "On the host" | `[agents] max_concurrent_threads_per_session`. | Works, but on v2 it means "children", and the effective slot count is that value + 1. Clearer: `features.multi_agent_v2.max_concurrent_threads_per_session` (slots including the root, default 4). |
| 10 | `examples/AGENTS.example.md:70-72` (named by S3) | v2 tools listed as `wait`, `send_input`, `close_agent`. | v2 tools are `spawn_agent`, `send_message`, `followup_task`, `wait_agent`, `interrupt_agent`, `list_agents`. There is no close; a finished child needs no action. |
| 11 | §3.3 "wait_agent" | Root waits with `wait_agent`. | Default wait is 30 s (minimum 10 s, maximum 1 h). Tell the model to use a long timeout and raise `default_wait_timeout_ms`, or the root polls every 30 seconds and burns tokens. |
| 12 | §5 risks | – | Add: `multi_agent_v2` and its sub-keys are absent from the official config reference; the docs call app-server "experimental and isn't supported for production workloads". Mitigation: pin the Codex version, `/doctor` check, protocol tests on each update. |

Unchanged and confirmed by the docs: `turn/steer` with `expectedTurnId` and its response, no
`turn/started` on a steer, `turn/interrupt`, subagents only on request by default, results
returning to the parent thread, `wake_on_agent_messages` not usable.

## 7. Not verified

- Nothing was run. In particular: that `multi_agent_mode_hint_text` changes the model's behaviour
  as intended, that the `Stop` guard keeps the root waiting without a loop, and the exact
  `turn/start`-as-steer response shape.
- The host's `CODEX_HOME/config.toml`, the installed version and `hooks.json` were not read (out
  of the job's reach); the version and the feature flag come from the brief.
- Docs pages not read: the changelog page (the `.md` twin returned 9 bytes), `codex-sdk`,
  `config-advanced` (downloaded, not read), `remote-connections` (one line read),
  `developer-commands`. SDK facts come from the repository README through a fetch subagent.
- Whether `thread/inject_items` is accepted during an active turn; whether scheduled tasks in a
  chat are reachable through app-server.
- Reading order of steered input versus child mail inside one model request.
- How the desktop app implements "Queue" (assumed to be `thread/queue/*`, not confirmed).
