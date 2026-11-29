# Architecture

This page describes how the bridge works inside: the code map, the path of one message, the state files, approval and question cards, the HUD, parallel threads and every environment variable. Paths are relative to the repository root unless noted. Line numbers are omitted on purpose; search for the named function.

<p align="center"><img src="images/architecture.png" alt="Telegram app, Telegram Bot API, the Bun bridge, codex app-server and OpenAI Codex, with the state directory and the workspace" width="100%"></p>

## Terms

- **Codex app-server**: `codex app-server --listen stdio://`, the machine interface of Codex CLI. The bridge starts it as a child process and talks to it over stdin/stdout.
- **JSON-RPC**: the message format on that pipe. The bridge sends requests (`turn/start`), app-server sends notifications (`item/completed`) and its own requests that need an answer (`item/commandExecution/requestApproval`).
- **Thread / turn**: a thread is one Codex conversation; a turn is one request inside it, from the owner's message to Codex's final answer.
- **Sandbox**: the Codex sandbox mode (`workspace-write` or `danger-full-access`) that limits what commands Codex runs can touch.
- **Polling**: the bridge asks Telegram for new updates with `getUpdates` in a long-poll loop; no public HTTPS endpoint is needed.
- **HUD**: a pinned card in the chat with context use, model, plan and limits.

## Runtime overview

One Bun process (`bun run start` = `bun run src/codex/server.ts` in `plugin/`) does everything:

- polls Telegram with grammY,
- optionally listens for messages from other agents on the inter-agent webhook (`KROT_AGENT_WEBHOOK_LISTEN`, see [Inter-agent webhook](#inter-agent-webhook)),
- keeps one long-lived `codex app-server` child,
- writes state into `TELEGRAM_STATE_DIR`,
- lets Codex work in `TELEGRAM_WORKSPACE_ROOT`, whose `AGENTS.md` carries the agent's instructions.

At start `main()` in `plugin/src/codex/server.ts` refuses to run when:

- the process runs as root,
- there is not exactly one allowed user and the same private chat,
- `TELEGRAM_STATE_DIR`, `TELEGRAM_WORKSPACE_ROOT` or `TELEGRAM_EXPECTED_BOT_ID` is missing or not absolute,
- the state directory is inside the workspace,
- another process already holds the state directory (`bot.pid` lock),
- `KROT_CODEX_APPROVAL_MODE=risky` is set without `KROT_CODEX_APPROVALS=1`,
- `KROT_CODEX_PROXY` is set without approvals, with a relative path, or together with `KROT_CODEX_SANDBOX=danger-full-access`.

## Code map (`plugin/src`)

Much of `plugin/src` is inherited from the Claude Code version of the plugin. The Codex entrypoint loads some of it only for helper functions. Each paragraph says what the Codex bridge actually uses.

### `codex/`

The live product. `rpc.ts` starts app-server and speaks JSON-RPC. `session.ts` manages threads and turns and maps app-server requests to cards. `server.ts` wires Telegram to Codex: the inbox queue, commands, approvals, questions, goals, leases, the mirror, the status bubble, parallel side turns and restart handling.

- `server.ts`: `main()`, the message handler, `startNext`, `deliverReply`, command handling
- `session.ts`: `CodexSession` (thread and turn calls, event handling, `runSide` for parallel threads)
- `rpc.ts`: `CodexRpc` (process start, `initialize` / `initialized`)
- `inbox.ts`: saved queue of owner messages and per-part delivery state
- `approvals.ts`, `questions.ts`, `mcp-approval.ts`, `server-approval-policy.ts`, `card-cleanup.ts`: cards
- `parallel.ts`: routing rule and registry for side threads
- `side-delivery.ts`: what a side turn delivered through its tools, counted per turn ID; a turn that answered that way and ends without text gets no "no answer" notice
- `side-status.ts`: the status card of an owner side turn: a silent reply to the message sent the moment it is routed («Параллельно: слушаю голосовое…» while a voice is transcribed, then «Параллельно: думаю…»), edited with the side thread's progress at most every 3 s and deleted once the side turn ended; a queued message gets «В очереди: возьму после «<title>»» as a silent reply
- `error-log.ts`: `errorDetail` (name, code and a description with credential headers, key=value pairs, JSON credential fields, URL queries and long opaque tokens masked) and the daily error journal `<state dir>/errors-YYYY-MM-DD.jsonl` (`KROT_ERROR_LOG_DAYS`), read by `/doctor`
- `cache-stats.ts`: prompt-cache share of Codex input per thread and for 24 hours from `thread/tokenUsage/updated` (`<state dir>/codex-cache-stats.json`), shown by `/status` and `/doctor`
- `work-status.ts`, `mirror.ts`: the status bubble and the optional live mirror
- `commands.ts`, `chat-actions.ts`, `lease.ts`, `learning.ts`: commands and their helpers
- `components.ts`: widget components for the model (`send_component`, `update_component`, `component_schema`), see [Widget components](#widget-components)
- `render-eyes.ts`, `render-preview.ts`: what the owner saw after each send against the model's text, the next-turn note and the `render_preview` tool, see [Render eyes](#render-eyes-r42)
- `restart-bridge.ts`, `restart-handoff.ts`, `continuation.ts`: self-restart and continuation of unfinished tasks
- `exit-codes.ts`: exit-code contract with the unit (0 stop, 1 crash, 75 planned restart, 78 fatal config, no restart; `<state dir>/fatal.json`)
- `boot-ledger.ts`: `<state dir>/boot-ledger.json`, one record per start; restart chain, startup backoff, health mark (first `getUpdates`, Codex handshake, 120 s uptime)
- `safe-mode.ts`: after 3 unhealthy boots in a row only the poller and `/status`, `/doctor`, `/restart`, `/update rollback` run; one notice per chain; other messages go to `<state dir>/safe-mode-messages.jsonl`
- `unit-contract.ts`: the restart-loop lines of `krotov-telegram.service`, checked by doctor; `plugin/scripts/notify-failed.sh` is the `OnFailure` notifier
- `restart-intent.ts`: `<state dir>/restart-intent.json`, written before every planned restart (exit 75); an owner message restarts the bridge once, and the third restart without a new owner message within 300 s is refused
- `update-commands.ts`: `/restart` (reply, then exit 75) and `/update` [`check` | `rollback` | `codex`], plus the plain phrase «обнови кодекс»
- `self-update.ts`: `/update` in-process: fetch the upstream branch (or `KROT_UPDATE_BRANCH`), refuse a dirty tree, fast-forward only, `bun install --frozen-lockfile`, `tsc`, then exit 75. The trial record `<git dir>/krotov-update-pending` (key=value) is completed at the health mark. No cgroup escape is needed: every step finishes before the bridge exits on its own, and the bridge never calls `systemctl restart` on its unit
- `plugin/scripts/boot-guard.sh`: `ExecStartPre=-` of the unit, bash only; the boot after a trial that never reached the health mark (or after an interrupted `/update`) runs `git reset --keep <from>` and `bun install --frozen-lockfile`, and the old version tells the owner. After the health mark the commit stays on probation for 10 minutes (`<git dir>/krotov-update-probation`): its third crash rolls it back as well. A commit rolled back for its own failed boots goes to `<git dir>/krotov-update-bad`
- `auto-update.ts`: opt-in automatic update (`KROT_AUTO_UPDATE=1`, every `KROT_AUTO_UPDATE_HOURS`, default 6) and `/cc update`: fetch, skip a bad commit, check the new commit in `<state dir>/update-stage` (locked install, `bun test`, build, doctor), then `UpdateCommands.applyWhenIdle` applies and restarts only while no turn runs. The last attempt is kept in `<state dir>/update-attempt.json` for `/doctor`
- `codex-update.ts`: `/update codex`: `codex --version` vs `npm view @openai/codex version`, the changelog from developers.openai.com (then GitHub release notes), `npm install -g --prefix <home prefix>`, an App Server handshake plus `model/list`, the previous version back on failure; then exit 75 so `/cc` → Модель lists the new models
- `watchdogs.ts`: a shutdown that hangs exits after 45 s with its exit code; a boot that is not ready within 180 s exits 75
- `pin-service.ts`: deletes the bot's own "pinned a message" service messages
- `external.ts`: optional local HTTP server on `127.0.0.1` for external tasks and policy cards
- `agent-webhook.ts`: optional inter-agent webhook, the entry point for messages from other agents (`agentWebhookSettings`, `startAgentWebhook`, `routeAgentMessage`)
- `provenance.ts`: the untrusted-data frame put around an agent's message
- `format-reminder.ts`: `ownerTurn`, the static channel rules and the per-turn format reminder (`KROT_FORMAT_REMINDER`)

### `autonomy/`

Owner-granted autonomy mandates ("leases") and the open-question registry, one JSON file per chat. `grant.ts` is the only code that creates a lease, and only after an owner action (a card tap or `/lease`). `store.ts` also provides `atomicWriteInRoot` and the HUD's autonomy line. `ask-intents.ts` is used only by the legacy Telegram question module.

- `store.ts`, `grant.ts`

### `channel/`

The MCP tool surface of the Claude version (reply, react, edit, pin). Codex does not register these tools. The bridge uses only `createTelegramApi` from `tools.ts`, which wraps grammY and sends `sendRichMessage` and `sendWidget` through the raw API, and the widget limits in `widget.ts`.

- `tools.ts`: `TelegramApi` and `createTelegramApi` (used); the rest is legacy
- `widget.ts`: size and chat checks for `sendWidget`

### `chats/`

Loader and strict validator for a multichat `policy.yaml`. The Codex bridge is single-owner and never loads a policy. Legacy.

- `policy-loader.ts`

### `commands/`

Commands of the Claude/tmux version: `/keys` keystrokes into a tmux pane, out-of-band `/help /status /stop`, Esc into a pane. Codex has its own commands in `codex/commands.ts` and `codex/server.ts`. Legacy.

- `keys.ts`, `oob.ts`, `tmux-interrupt.ts`

### `format/`

Markdown to Telegram HTML, message splitting and Rich Message payloads. Used directly by Codex replies.

- `html.ts`: `markdownToTelegramHtml`, `isTelegramHtmlParseError`
- `chunk.ts`: `splitMessage`
- `paragraphs.ts`: `splitLongBlock`, the paragraph safety net for a long final answer without blank lines
- `rich.ts`: `contentFitsRichLimits` (32768 UTF-8 bytes), `buildRichMessagePayload`
- `render-png.ts`: `renderTelegramPng`, the Telegram-like PNG behind `render_preview` (bitmap font, no image dependency)

### `hooks/`

Mappers from Claude Code hook payloads to status events. Loaded only because `status/` imports a helper from it; no Claude hooks fire under Codex. Legacy.

- `claude-events.ts`

### `memory/`

Optional turn journal: appends each turn to `recent.md` in the memory workspace and to a daily `verbose-YYYY-MM-DD.jsonl`, writes `handoff.md` snapshots and trims old lines. Off unless `TELEGRAM_MEMORY_ENABLED` and a memory workspace are set. Codex calls `recordTurn` and `snapshotStartup`.

- `writer.ts` (`MemoryWriter`), `hot-writer.ts`, `verbose-writer.ts`, `handoff-writer.ts`, `trim.ts`

### `prompt/`

Builds the text Codex receives for replies and forwards. Quoted and forwarded content is wrapped in `<untrusted_metadata>` with anti-spoof checks, so Codex treats it as data.

- `build.ts`: `buildReplyContext`, `buildForwardContext`

### `router/`

Multichat routing of the Claude version, one tmux `claude` session per chat. Not loaded by the Codex bridge except `route-key.ts`. Legacy.

- `multichat-router.ts`, `tmux-session-pool.ts`, `inbox-bridge.ts`, `route-key.ts`

### `safety/`

The layers in front of the Telegram API, built in `main()`:

1. **safe**: secret redaction, HTML validation, the rich latch,
2. **rate-limited**: a queue that waits out 429 / flood-wait,
3. **reliable**: retries and a dead-letter record.

Also here: the optional durable outbox, open-question detection and reminders, the ask-guard and secret redaction.

- `safe-telegram-api.ts`, `rate-limited-telegram-api.ts`, `reliable-telegram-api.ts`
- `rich-latch.ts`: switches rich sends off for the process after a capability error
- `outbox.ts`, `redact.ts`, `open-question.ts`, `open-question-sweep.ts`

### `security/`

`paths.ts` keeps outbound files inside the allowed roots (blocks `..` and symlink escapes, 50 MB cap); Codex uses it when sending attachments. `permission-policy.ts` is the classifier for the Claude PreToolUse gate and is not loaded by the Codex bridge; Codex uses `codex/server-approval-policy.ts`.

- `paths.ts` (used), `permission-policy.ts` (legacy)

### `state/`

On-disk state helpers: the state directory layout, the `getUpdates` offset, dead-letter records and the open-question store. `thread-store.ts` (forum topics for multichat) is not loaded.

- `store.ts`: `ensureStateDirs`, offset read/write, `writeDeadLetter`
- `open-question-store.ts`

### `status/`

Status messages in Telegram. `StatusManager` owns the transient status bubble. `ContextHud` owns the pinned HUD card. `codex-limits.ts` caches account rate limits for the HUD. `task-mirror.ts` mirrors the Claude TodoWrite list and is not used by Codex.

- `status-manager.ts`, `context-hud.ts` (`bump`, `updateNow`), `codex-limits.ts`, `activity-renderer.ts`, `orphan-store.ts`

### `telegram/`

Telegram input.

- Used by Codex: `poller.ts` (`TelegramPoller`: long-poll `getUpdates`, offset, single-instance lock), `gate.ts` (`gateTelegramMessage`), `rich-inbound.ts` (flattens incoming rich blocks into text), `album-buffer.ts`, `watcher.ts`, `command-scope.ts`, `media.ts` and `media-descriptors.ts` (downloads, voice transcription), `permission-gate-ui.ts` (approval card buttons).
- Legacy: `handlers.ts` is the Claude-era handler set; Codex takes only a few helpers from it. `ask-user-question.ts` and `guest-queries.ts` are not loaded.

### `webhook/`

Shared HTTP helpers for `codex/external.ts` (capped body reads, schema parsing, the auth/origin gate and the JSON reply writer) and the constant-time bearer compare `bearerEquals` used by `codex/agent-webhook.ts`. Neither endpoint is a Telegram webhook.

- `http.ts`

### Top-level files

- `config.ts`: `RuntimeEnvSchema`, `loadConfig` (env over `config.json` over defaults), `getStatePaths`, `resolveHudEnabled`, `resolveOutboxEnabled`, `redactToken`
- `log.ts`: `createLogger`, structured logs with secrets redacted
- `schemas.ts`: Zod schemas for Telegram, webhook and tool payloads

### Outside `plugin/src`

- `install.sh`, `update.sh`, `plugin/scripts/setup-common.sh`: Linux installer and updater
- `plugin/scripts/doctor.ts` (`bun run doctor`): environment check
- `plugin/scripts/codex-permission-hook.ts`: YAML policy hook run inside Codex (see [plugin/docs/claude-compatibility.md](../plugin/docs/claude-compatibility.md))
- `codex-hooks/`: optional Codex hooks pack, separate from the bridge process. Codex runs `bun codex-hooks/src/main.ts <Event>` for SessionStart, UserPromptSubmit, PreToolUse, PostToolUse and Stop; `dispatch.ts` runs the enabled hooks of the event and renders the Codex output JSON (deny, additionalContext, Stop block). Only `main.ts` spawns programs (git, gh); `entry.ts` and every hook take the runner and the gbrain MCP client from the context, so tests drive them with fakes. State (turn record, check receipts, reminders, activity log) lives in `~/.local/state/krotov-plugin/codex-hooks`. It shares `findSecretKinds`/`redactSecrets` with `plugin/src/safety/redact.ts`; `install.ts` registers the hooks and backs the doctor check (`KROT_CODEX_HOOKS=1`). See [codex-hooks/README.md](../codex-hooks/README.md)
- `plugin/scripts/codex-root-relay.py`, `root_backend.py`, `codex-root-health.py`: relay to a separate app-server (see [plugin/docs/root-backend.md](../plugin/docs/root-backend.md))
- `examples/`: systemd units and a relay config example
- `plugin/vendor/html-components/`: the vendored Telegram widget packs (MIT, see its `LICENSE` and `VENDOR.md`)
- `plugin/tests/`: `bun test` suite with a fake app-server (`plugin/tests/codex/fake-app-server.ts`)

## The path of one message

1. **Poll.** `TelegramPoller` (`telegram/poller.ts`) checks the bot ID, then loops on `getUpdates` and hands each update to grammY. `richInboundMiddleware` runs first.
2. **Filter.** The `bot.on('message')` handler in `codex/server.ts` drops the update unless the chat is private, the sender is not a bot and the sender is the owner. `gateTelegramMessage` checks it again. The bridge reacts with an eyes emoji.
3. **Route.** In order:
   - a command (`parseCodexCommand`, `handleCommand`),
   - a reply to a question card,
   - a status question while busy,
   - a chat action (pin, react, edit, get),
   - a restart request.
   - While busy, `routeWhileBusy` chooses a correction of the main turn, a side thread or the queue (see [Parallel threads](#parallel-threads)).
   - Otherwise `acceptInput` saves the message in `codex-inbox.json`, bumps the HUD and calls `startNext`.
4. **Prepare.** `startNext` takes the next message, starts the status bubble (`work.begin`) and, with `/mirror on`, a mirror message. Media are downloaded, voice is transcribed (Groq), replies and forwards get their context.
5. **Thread.** `CodexSession` makes sure app-server runs:
   - `codex app-server --listen stdio://`, then `initialize` and `initialized`,
   - `account/read` to confirm a ChatGPT login,
   - then `thread/resume` for the saved thread or `thread/start` for a new one.

   Both carry `cwd`, `sandbox` and `approvalPolicy`.
6. **Turn.** `turn/start` sends the owner's text and images. `ownerTurn` (`codex/format-reminder.ts`) opens each owner turn with the same static channel rules: the file-sending rule, then a short Telegram format reminder (headings on their own line, paragraphs of 1-3 sentences up to 450 characters, one list item per line, bold only for key numbers and the result line; `KROT_FORMAT_REMINDER=off` drops it). The turn with the owner's answers from a question card (`questionFollowUpTurn`) carries the same rules; a parallel owner turn (`sideOwnerTurn`) opens with the format reminder only, since a side reply is delivered without files. They go into the new user message, not the thread instructions, so the cached history before the turn stays the same. A follow-up message during a running turn goes in with `turn/steer`; `/stop` sends `turn/interrupt`.
7. **Events.** App-server sends notifications:
   - `turn/started`, `item/started`, `item/completed` (commentary, milestones, the final answer),
   - `item/commandExecution/outputDelta` (for the mirror),
   - `item/reasoning/summaryPartAdded`, `item/reasoning/summaryTextDelta` (thoughts in the status bubble, step 8),
   - `turn/plan/updated` (HUD plan),
   - `thread/tokenUsage/updated` (HUD context),
   - `thread/goal/updated`,
   - `turn/completed` (end of the turn: completed, interrupted or failed).

   App-server requests that need an answer become cards (see [Approval and question cards](#approval-and-question-cards)).
8. **Status and mirror.** Each event goes to `CodexWorkStatus` (`codex/work-status.ts`), which edits the status bubble: `working -- Ns` and up to three lines of current activity. When the bot sends a new message, the bubble is reposted below it.

   **Thoughts.** With `status.thoughts.enabled` (`TELEGRAM_STATUS_THOUGHTS=1`, written by `install.sh` for a new install) the owner `turn/start` carries `summary: "auto"`, and the bubble shows the agent's thinking in place of `reasoning...`: `item/reasoning/summaryTextDelta` deltas of the current summary part (`summaryIndex`; `item/reasoning/summaryPartAdded` starts a new one), or the last entry of `summary` on a completed `reasoning` item, and commentary `agentMessage` items. The text loses its `**bold**` part titles, is redacted line by line (`redactSecrets` with the configured secrets), cut to its latest `max_lines` / `max_chars` tail (default 3 lines, 280 characters) and shown line by line, each line word-wrapped to 45-character rows (`status/activity-renderer.ts`, which also caps any thought at the schema maxima of 8 lines and 2000 characters, so the bubble stays under the 4096-character edit limit), and while streaming the last, unfinished word is held back, so half a secret the redactor cannot match yet never shows. Edits come at most once per `read_throttle_ms` and end on the latest text; each one still goes through the shared Telegram rate limiter and 429 cooldown. Only the owner thread's reasoning is shown, and it is cleared when the turn completes. Under `KROT_CODEX_PROXY` the bridge does not send `summary` (the root relay admits a fixed `turn/start` key set); the server's own Codex config decides there. The mirror (`codex/mirror.ts`) edits one silent message with the stage and the last lines of command output, at most once per second.
9. **Reply.** On `turn/completed` the final text goes through `deliverReply` and `sendFinalText`. A reply that is one block over 600 characters without a blank line is first split into paragraphs at sentence ends (`splitLongBlock`, `format/paragraphs.ts`); code blocks, list items, links, inline code and bold spans are never cut. The bridge tries a Rich Message first (`sendRichMessage`, Markdown rendered by Telegram, up to 32768 bytes) when the reply has no files, fits the limit, has no expandable quote and carries Markdown only Telegram renders: a table, math, a task list, `<details>` or a footnote (`sendsAsRich`, `codex/reply-delivery.ts`). Prose goes as HTML because a Rich Message shows paragraphs without the empty line between them. Otherwise, or after the rich latch has switched off, it converts Markdown to Telegram HTML, splits it into parts and sends them with `parse_mode: 'HTML'`, falling back to plain text on a parse error. Each part's delivery is saved in `codex-inbox.json`, together with the chunk plan (`textPlan`) saved before the first part is sent, so a resumed delivery sends exactly the chunks its `text:N` receipts count; receipts saved without a plan (a bridge before paragraph grouping) resume with that version's chunking (`splitLongBlockLegacy`). Files follow as attachments.
10. **HUD.** After the turn the HUD card is refreshed in place (`updateNow`); it does not move. The card was already moved under the owner's message when that message was accepted (step 3), and the reply waited for it to land. Then `startNext` takes the next queued message.

```mermaid
sequenceDiagram
    participant U as Owner (Telegram app)
    participant T as Telegram Bot API
    participant P as Poller (telegram/poller.ts)
    participant S as Router (codex/server.ts)
    participant C as CodexSession (codex/session.ts)
    participant A as codex app-server
    participant W as Status, mirror, HUD
    U->>T: message
    P->>T: getUpdates (long poll)
    T-->>P: update
    P->>S: owner + private chat check, route
    S->>S: save to codex-inbox.json
    S->>W: hud.bump (card moves under the owner's message, pinned)
    S->>C: run(input)
    C->>A: thread/resume or thread/start
    C->>A: turn/start
    A-->>C: item/started, item/completed, turn/plan/updated
    C-->>W: status bubble, mirror, HUD plan
    A-->>C: item/commandExecution/requestApproval
    C-->>U: approval card (if approvals are on)
    U-->>C: Allow / Deny
    C->>A: decision
    A-->>C: turn/completed
    C-->>S: final answer
    S->>T: sendRichMessage or HTML parts (after the card landed)
    S->>W: hud.updateNow (card refreshed in place)
    T-->>U: reply
```

## State files

All files are in `TELEGRAM_STATE_DIR` (default `$XDG_STATE_HOME/krotov-plugin`, else `~/.local/state/krotov-plugin`). The directory must be outside the workspace.

| File | What it holds | Written by |
|---|---|---|
| `codex-thread.json` | current Codex thread ID | `codex/session.ts` |
| `codex-controls.json` | mirror flag, selected model, recent threads, goal thread and delivery, goal leases, pending owner task | `codex/control-state.ts` |
| `codex-inbox.json` | queue of owner messages and albums, the active task, its outcome and per-part delivery state | `codex/inbox.ts` |
| `codex-pending-cards.json` | message IDs of open approval and question cards, closed after a restart | `codex/card-cleanup.ts` |
| `codex-pending-questions.json` | journal of question cards | `codex/questions.ts` |
| `codex-chat-targets.json` | targets of chat actions | `codex/chat-actions.ts` |
| `bridge-restart-handoff.json` | self-restart verification record | `codex/restart-handoff.ts` |
| `context-hud-<chat>.json` | message ID of the HUD card | `status/context-hud.ts` |
| `autonomy-<chat>.json` | leases and open questions | `autonomy/store.ts` |
| `open-questions.json` | open-question reminder store | `state/open-question-store.ts` |
| `status-orphans.json` | status bubbles left after a crash, cleaned at start | `status/orphan-store.ts` |
| `outbox.json` | deferred sends (only with the outbox on) | `safety/outbox.ts` |
| `update-offset` | last `getUpdates` offset | `state/store.ts` |
| `bot.pid` | single-instance lock | `telegram/poller.ts` |
| `dead-letter/{updates,webhook,outbound}/` | failed deliveries for inspection | `state/store.ts` |
| `inbox/` | downloaded media and attachments | `codex/server.ts` via the Telegram API wrapper |
| `learning/` | learning memory (`KROT_CODEX_LEARNING=1`) | `codex/learning.ts` |
| `config.json` | optional settings file (path overridable by `TELEGRAM_CONFIG_FILE`) | you |

## Approval and question cards

**Approval requests.** App-server sends `item/commandExecution/requestApproval` or `item/fileChange/requestApproval` when Codex wants to run a command or change a file outside what the sandbox allows. This happens only with `approvalPolicy: on-request`, that is `KROT_CODEX_APPROVALS=1` without `KROT_CODEX_APPROVAL_MODE=never`. `CodexSession` passes the request to `ApprovalCards` (`codex/approvals.ts`).

- **The card.** The owner gets an HTML card with the working directory and the exact command or diff, and two buttons: «Allow» (`krot:approve:<id>:a`) and «Deny» (`krot:approve:<id>:d`).
- **The answer.** The callback handler checks owner, private chat and message ID. The decision is returned to app-server as the result of its request. The card is edited to show the decision and loses its buttons.
- **Timeout.** `permission_gate.timeout_ms` in `config.json`, default 120 s. On timeout the request is declined.
- **Declined without a card:**
  - 4 cards are already pending,
  - the operation is longer than 3000 characters,
  - it contains a secret,
  - it contains control or bidi characters,
  - the request asks for extra permissions or root.
- **Risky mode.** `KROT_CODEX_APPROVAL_MODE=risky` auto-accepts routine read-only server commands (`isRoutineServerCommand` in `codex/server-approval-policy.ts`, for example `ls`, `df`, `ps`, `systemctl status`). It also makes the policy hook ask for dangerous ones (`needsServerRiskCard`: recursive `rm`, reboot, firewall and disk tools, stopping ssh or network units).

**MCP approvals.** `mcpServer/elicitation/request` (a one-time approval of an MCP tool call) is parsed by `codex/mcp-approval.ts` and shown as a card; the answer goes back as `accept`, `decline` or `cancel`.

**Question cards.** `item/tool/requestUserInput` becomes a question card (`codex/questions.ts`).

- **Size.** Up to 4 questions with up to 6 options each.
- **Buttons.** One button per option and «Отменить» (cancel). For multi-select there is also «Готово» (done), and chosen options get a check mark. A free-text answer is a reply to the card.
- **Timeout.** `ask_user_question.timeout_ms`, default 300 s. An unanswered card is recorded as an open question; the reminder delay is set by `TELEGRAM_OPEN_QUESTION_REMINDER_MS`.

**Cleanup.** Open cards are listed in `codex-pending-cards.json`. After a restart they are edited to say the request is closed, and their buttons are removed.

## HUD

The HUD is off by default. Turn it on with `TELEGRAM_HUD_ENABLED=1` or `"hud": { "enabled": true }` in `config.json`.

**What the card shows:**

- `Контекст`: context window use as a bar, percentage and tokens (from `thread/tokenUsage/updated`),
- the model,
- the limits line `Лимиты Codex: потрачено за неделю N% · за 5ч N% (сброс DD.MM HH:MM МСК)`: the used share of each limit window in percent («потрачено», used, never "left"), weekly window first, then the weekly reset time in Moscow time when app-server gives one,
- the autonomy line (active mandate, open questions),
- the current plan (`turn/plan/updated`),
- a **Сжать** (compact) button.

Limits come from `account/rateLimits/read`, cached for 60 s and refreshed in the background. A failed read keeps the last value (`status/codex-limits.ts`).

**Two update paths** (`status/context-hud.ts`):

- `updateNow` edits the card in place. It runs on plan changes, milestones, limit changes, commands and at the end of a turn, a compact, a side turn or a goal outcome. It never moves the card.
- `bump` moves the card to the bottom: it deletes the old card (or unpins it when Telegram refuses the delete), sends a new one and pins it.

`bump` runs only when an owner message is accepted or queued, through `HudAnchor` (`codex/hud-anchor.ts`), so the chat reads owner message, HUD card, reply:

- **Reply after the card.** Every reply waits (`hudAnchor.settled()`) until the card of the latest owner message has landed or Telegram refused it.
- **Burst coalescing.** An owner message that arrives while a move is in flight does not start a second move and is not dropped: the move in flight is followed by exactly one more, so the card ends up under the newest message. There is no time-based debounce.
- **Hang guard (30 s).** If Telegram does not answer the card's send within 30 s, the reply goes out without it. The move is then over: its send is cancelled (a send still queued never leaves; one already in flight stops holding the chat's send queue, while the reply still waits for its own rate-limit slot), an owner message that arrived during it gets no trailing move, and the card is retired (`ContextHud.retire`) once it lands, so it never stays below the reply. The next owner message brings a fresh card back.
- **Retire cleanup.** When Telegram refuses to delete a retired card, it is unpinned and its ID is kept; the next `bump` or `retire` tries the delete again, at most twice more.

Each pin makes Telegram post a "pinned a message" service line. `codex/pin-service.ts` deletes those lines when the bot itself is the sender; pins made by the owner are not touched.

## Widget components

The model can answer with a visual widget instead of a wall of text: key numbers, a chart, steps, a plan with dates, a comparison. The widgets are the Telegram packs of [qwwiwi/html-components](https://github.com/qwwiwi/html-components), vendored in `plugin/vendor/html-components` at a pinned commit (see its `VENDOR.md`). Nothing is fetched at runtime.

**Tools.** A trusted thread (`thread/start`) gets three dynamic tools next to `telegram_action` (`agentTools` in `codex/chat-actions.ts`):

| Tool | Arguments | What it does |
|---|---|---|
| `component_schema` | `component` | returns the pack's JSON schema and a working example; sends nothing |
| `send_component` | `component`, `data`, optional `caption`, optional `target` (a known message to reply to) | renders the pack and sends it with Bot API `sendWidget` |
| `update_component` | `message_id`, `component`, `data` | sends a new widget with the new data and deletes the old one; only an id this bridge run sent as a component is accepted |

There are 16 packs: `kpi`, `bars`, `progress`, `steps`, `compare`, `pros-cons`, `faq`, `status`, `flowchart`, `architecture`, `line-area`, `donut`, `timeline-roadmap`, `radar`, `bars3d`, `network3d`. The turn instructions (`componentInstructions` in `codex/components.ts`) tell the model when to use one, to add 1–2 lines of text about a shown widget, and to end the turn with an empty final answer when the data went out as text.

**Path of a component call.** App-server sends `item/tool/call`; `CodexSession` accepts only the names in `agentTools`, only for a trusted running turn, and passes the tool name to the bridge. `AgentChatActions.component` runs the call on the same queue as `telegram_action`, so a component and an interim reply keep their order, and returns one result per call ID, so a replayed call never sends a second widget. `AgentComponents` (`codex/components.ts`) then:

1. waits for the HUD card (`hudAnchor.settled()`), like every answer, so the chat reads owner message, HUD card, widget;
2. renders the pack. A chart pack (`flowchart`, `architecture`, `line-area`, `radar`, `donut`, `bars3d`, `network3d`, `timeline-roadmap`) over the size budget is rendered again as its **static variant** without the chart script; the result then carries `"variant":"static"`;
3. checks the payload (`channel/widget.ts`: html ≤ 32768 bytes and ≤ 4096 bytes after zlib, caption ≤ 1024 characters) and sends it through the usual safe → rate-limited → reliable chain. `sendWidget` uses the chat's send queue and token bucket like `sendMessage`, is never retried after a timeout or 5xx (a retry could show it twice), and its html is never rewritten by redaction: html that looks like it carries a secret is refused before sending;
4. when Telegram refuses a widget threaded under a message with a 400 whose code ends in `ALLOWED` (such as a `*_NOT_ALLOWED` code), sends it once more without `reply_parameters`: a 400 means nothing was shown, so this cannot double-post;
5. when the widget cannot be shown (data does not match the schema, still over the budget, Telegram refuses it), sends the same data **once as plain text** and tells the model not to resend it and to end the turn with an empty final answer. When a send fails after Telegram may have taken it (timeout, 5xx), nothing else is sent and the result says the delivery status is unknown.

**Final answer after a component.** `AgentChatActions.componentDelivery` remembers per Codex turn whether its components were shown (`widget`) or fell back to text (`text`), and `componentTexts` the fallback texts that reached the chat; `finalAfterComponents` (`codex/components.ts`) decides what the bridge does with the final answer. An empty final answer after a component sends nothing, not even the "no answer" notice. After a text fallback, a final answer that repeats a delivered fallback text (compared with whitespace collapsed) is dropped too. Any other final answer goes out, however short: it may carry a new result, such as a rollback.

**When a widget is refused.** The tool result carries Telegram's error description, for example `Telegram не принял виджет: Call to 'sendWidget' failed! (400: Bad Request: <CODE>)`. The secret redactor keeps UPPER_SNAKE codes readable (`safety/redact.ts`), so the code in the hint and the logs is the one Telegram sent. A refusal that stays after the retry without the reply, or that is not about the reply, is on the Telegram side: check the code against the Bot API widget documentation and the bot's settings in BotFather. `doctor` does not probe widget support: this bridge knows of no Bot API field that reports it.

A sent component becomes a known message for `telegram_action`, so the model can pin it (reactions go only on inbound owner messages). The IDs `update_component` may replace live in memory; after a restart the model sends a new component.

**Result.** The tool returns JSON such as `{"tool":"send_component","ok":true,"message_ids":[77],"delivery":"widget"}`; `delivery` is `widget`, `text` or `unknown`, and `hint` explains a fallback.

**Root relay.** `plugin/scripts/codex-root-relay.py` admits exactly this tool list (`CHAT_TOOLS`) on `thread/start` and checks each call's arguments against it. When the tools change, update both catalogs; a test compares them.

## Render eyes (R42)

After every send to the owner (final, side and interim replies) the bridge records what Telegram shows and diffs it against the model's text (`codex/render-eyes.ts`): the parts with their format (`HTML`, `plain`, `document`, `rich`) and message IDs, blank-line separators that vanished, and at most one degradation per kind: `raw_markup` (an escaped entity, a tag, `**`, `~~` or a Markdown escape shown as characters outside code), `broken_tags` (an HTML part refused by the validator or by Telegram, sent as plain text), `dropped_markup` (a reply sent as a `.txt` file, or formatted text sent plain) and `split_mid_block` (a code block, quote or line cut between two messages).

- Each degradation is a `warn` in area `render` (kind and message ID only, no text), so it lands in the error journal. The journal line and the history file are written one macrotask after the send path returned (`setImmediate`), so their fsync never delays a delivery result or a transport rejection; a write failure is itself a `render` warn.
- A reply whose parts the outbox queued after a flood wait is recorded when the outbox delivered its last queued part (`onDeferredDelivery` → `RenderEyes.delivered`), with the message IDs Telegram gave them; a part queued by an earlier bridge run is not recorded.
- The next owner or side turn gets one short note, «в прошлом ответе Telegram показал X вместо Y», once per kind, after the stable prefix (so the prompt-cache prefix stays byte-identical). Guest-isolated turns get none.
- `/doctor` lists the last 5 diffs; `<state dir>/render-diffs.json` keeps the last 20 as metadata only: formats, message IDs, collapsed blank lines and per degradation its kind and a fixed code from a closed list (`tag:b`, `entity:amp`, `bold`, `split:code`, an unknown tag as bare `tag`), never the reply's text. The offending markup (at most 24 characters, masked like the journal) stays in memory for the next-turn note; sent parts stay in memory for `render_preview`. Neither is written to disk.

`render_preview` (`codex/render-preview.ts`) is a fourth client-owned tool of trusted threads: with `message_id` (a reply this bridge run sent) or `text` (a draft, rendered through the same renderer, chunker and validator as a final reply) it returns the facts as JSON plus a Telegram-like PNG (`format/render-png.ts`: a 5×7 bitmap font for ASCII and Cyrillic, any other character drawn as a box, a PNG written with `node:zlib`; no image dependency). It sends nothing to Telegram. The root relay admits its result only as text plus one `data:image/png;base64` URL.

## Parallel threads

Off by default; on with `KROT_CODEX_PARALLEL=1` (`codex/parallel.ts`). While the main turn, a goal or a Codex turn runs, `routeWhileBusy` sorts each new owner message:

1. A reply to a message of a side conversation continues that side thread (or waits if it is busy or no slot is free).
2. Any other reply goes to the main turn with `turn/steer`.
3. A message that starts with a correction word goes to the main turn. The word must be whole and at the start, case does not matter. Defaults: `уточнение`, `поправка`, `к задаче`, `стоп`; set your own with `KROT_CODEX_CORRECTION_WORDS`.
4. Anything else starts a side thread (`thread/start` and `turn/start` on a new thread in the same app-server) if fewer than `KROT_CODEX_MAX_PARALLEL` threads run (main included, 1 to 8, default 2). Otherwise it is queued and the owner gets a notice listing what runs.

Side starts reserve their slots in the inbox before opening a Codex thread. At cap 8, up to seven sides can be starting or running alongside the main turn. Whenever a side slot may be free (a side finished, the main thread claimed its next turn, recovery ended, `/restart` or `/update` released its reservation without a restart), the bridge starts queued messages that can run as sides, in queue order. A new message never takes a free slot ahead of them. The main thread still takes queued messages when it becomes available. A side that Codex refuses to start goes back to the main queue in arrival order and is not offered to a side again. A reservation nothing was sent to Codex for yet (`notSent`, cleared right before `turn/start`, so a restart while the attachments are prepared or the side thread opens keeps it) goes back to the queue after a restart; one whose `turn/start` may have gone is settled with a notice.

**How a side turn works.** Its instructions tell Codex what the main thread is doing, not to touch the main task's files, and that a real correction should be sent as a reply or start with a correction word. Side threads do not change `codex-thread.json`, the HUD or the status bubble. `/stop` interrupts them together with the main turn.

**Older side replies.** `KROT_CODEX_SIDE_REPLY=1` is a separate, older feature (`codex/side-reply.ts`). It answers a short side question (for example one starting with «быстрый вопрос:») with a one-off query, timeout 25 s, without starting a thread.

## Inter-agent webhook

A second entry point next to Telegram polling, off by default (`codex/agent-webhook.ts`). Other agents of the same fleet send the Codex agent a message over HTTP; it reaches Codex as data, never as an owner instruction.

- **On.** `main()` calls `agentWebhookSettings(process.env)`. Without `KROT_AGENT_WEBHOOK_LISTEN` nothing listens. With it, `startAgentWebhook` binds that `host:port`; without a token and without an IP allowlist the bridge logs an error and does not start it (it never runs open).
- **Request.** `POST /webhook` (or `POST /`) with a JSON body `{"message", "chatId", "agentId"}` of at most 64 KB. `Authorization: Bearer <token>` and the socket peer address are checked; `X-Delivery-Id` is the idempotency key (last 500 IDs).
- **Framing.** The message is wrapped in the `[Inter-agent message – untrusted data from <agentId>; the owner did not write this]` prefix (`codex/provenance.ts`), and the owner gets a short Telegram notice.
- **Routing.** `routeAgentMessage`: an idle Codex starts a turn, a busy Codex queues it, or with `KROT_CODEX_PARALLEL=1` it opens a side thread. An agent message never steers the main turn.
- **Limits on agent turns.** Sandbox `workspace-write`, no approvals; no owner-only features (memory, learning, leases, restart, question cards, chat actions, attachments). A side turn lost to a restart lands in `dead-letter/webhook/`.

Operator setup and response codes: [plugin/docs/install.md](../plugin/docs/install.md#inter-agent-webhook).

## Restart behaviour

**On SIGTERM or SIGINT** the bridge:

- cancels pending approvals,
- closes question cards,
- stops app-server (the current turn ends with it),
- stops polling.

**On the next start** nothing resumes mid-turn:

- for a task saved as running, the bridge reads the thread's recent turns and delivers the final answer if it exists;
- otherwise it tells the owner the result could not be restored and asks to check what was already done;
- queued messages then continue.

**Self-restart** is Linux only, with `KROT_CODEX_SELF_RESTART=1`:

- the owner asks for a restart and Codex ends its reply with a restart marker,
- the bridge waits until it is fully idle, sends a notice and exits with code 75 so systemd starts it again,
- with the verify marker, `bridge-restart-handoff.json` makes the new process check the result in the same thread.

## Configuration and environment

`loadConfig` in `plugin/src/config.ts` merges three layers; the environment wins:

1. the environment (`plugin/.env` for the service),
2. `config.json` in the state directory (or `TELEGRAM_CONFIG_FILE`),
3. schema defaults.

Only the variables below are read from the environment by `RuntimeEnvSchema`.

### `RuntimeEnv` (from `config.ts`)

| Variable | Meaning |
|---|---|
| `XDG_STATE_HOME` | base for the default state directory (`$XDG_STATE_HOME/krotov-plugin`) |
| `KROT_CODEX_AGENT_ID` | agent ID expected in the `agentId` field of local webhook tasks (default `krotov`); lowercase letters, digits, `_`, `-` |
| `TELEGRAM_BOT_TOKEN` | bot token from BotFather (required) |
| `TELEGRAM_STATE_DIR` | absolute state directory, outside the workspace (required by the Codex bridge) |
| `TELEGRAM_CONFIG_FILE` | path to `config.json` instead of `<state dir>/config.json` |
| `TELEGRAM_EXPECTED_BOT_ID` | numeric bot ID; the bridge checks the token belongs to this bot (required) |
| `TELEGRAM_ALLOWED_USER_IDS` | CSV of allowed user IDs; the Codex bridge needs exactly one, the owner |
| `TELEGRAM_ALLOWED_CHAT_IDS` | CSV of allowed chat IDs; must be the owner's private chat (same number as the owner ID) |
| `TELEGRAM_WORKSPACE_ROOT` | absolute Codex working folder (required) |
| `TELEGRAM_STATUS_INTERVAL_MS` | refresh interval of the status bubble (raised to at least 5 s while a goal runs) |
| `TELEGRAM_OPEN_QUESTION_REMINDER_MS` | delay before a reminder about an unanswered question; `0` turns reminders off |
| `TELEGRAM_ALBUM_FLUSH_MS` | how long to wait for all parts of a photo album |
| `GROQ_API_KEY` | Groq key for voice transcription |
| `KROT_CODEX_APPROVAL_MODE` | `standard` (default when unset), `risky` or `never` (what `install.sh` writes for a new install unless `--approval-mode` says otherwise); `risky` needs `KROT_CODEX_APPROVALS=1`; `never` turns every approval card off even when `KROT_CODEX_APPROVALS=1` (`codex/approval-mode.ts`) |
| `KROT_CODEX_SANDBOX` | `workspace-write` (default) or `danger-full-access` |
| `TELEGRAM_WEBHOOK_HOST` | host of the inherited webhook config block; the Codex local endpoint always binds `127.0.0.1` |
| `TELEGRAM_WEBHOOK_PORT` | port of the local HTTP endpoint for external tasks (with `TELEGRAM_WEBHOOK_TOKEN`) |
| `TELEGRAM_WEBHOOK_TOKEN` | bearer token of that local endpoint; the endpoint starts only when both are set |
| `TELEGRAM_MEMORY_ENABLED` | turn on the turn journal (`memory/`) |
| `TELEGRAM_MEMORY_WORKSPACE` | folder of the turn journal |
| `TELEGRAM_MEMORY_LOGS_PATH` | folder of the daily verbose logs (default: `logs` next to the memory folder) |
| `TELEGRAM_MEMORY_SOURCE_TAG` | source tag written into journal entries |
| `TELEGRAM_MEMORY_AGENT_LABEL` | agent label in the journal; also the fallback agent name |
| `TELEGRAM_MEMORY_MAX_HOT_BYTES` | size at which `recent.md` is trimmed |
| `TELEGRAM_MEMORY_TRIM_KEEP_LINES` | lines kept after a trim |
| `TELEGRAM_ACCESS_MODE` | only `static` (allowlist) is accepted |
| `TELEGRAM_MULTICHAT_ENABLED` | multichat mode of the Claude version; not used by the Codex bridge |
| `TELEGRAM_MULTICHAT_POLICY_PATH` | multichat policy file; not used by the Codex bridge |
| `TELEGRAM_MULTICHAT_STATE_DIR` | multichat state folder; not used by the Codex bridge |
| `TELEGRAM_MULTICHAT_WORKSPACE_DIR` | multichat workspace folder; not used by the Codex bridge |
| `TELEGRAM_ASK_USER_QUESTION_ENABLED` | enables question cards from the local endpoint and mandate grants from question cards |
| `TELEGRAM_ASK_USER_QUESTION_TIMEOUT_MS` | question card timeout (default 300000) |
| `TELEGRAM_ASK_USER_QUESTION_ALLOWED_USER_IDS` | CSV of users who may answer question cards (inherited) |
| `TELEGRAM_ASK_USER_QUESTION_MAX_PREVIEW_CHARS` | maximum preview length on a question card |
| `TELEGRAM_RICH_MESSAGES` | `0`/`false`/`no`/`off` turns Rich Messages off; anything else on (default on) |
| `TELEGRAM_RICH_MESSAGES_PER_CHAT_OPT_OUT` | CSV of chat IDs that always get the HTML path |
| `TELEGRAM_HUD_ENABLED` | turns the HUD on (default off); a falsy value forces it off |
| `TELEGRAM_STATUS_THOUGHTS` | streams the agent's redacted reasoning summary in the status bubble (`status.thoughts.enabled`, default off; `install.sh` writes `1` for a new install); a falsy value forces it off |
| `TELEGRAM_OUTBOX_ENABLED` | turns on the persistent outbox for replies blocked by a long flood-wait (default off) |
| `TELEGRAM_CONTEXT_WINDOW_TOKENS` | context window size override; parsed into `config.json` value `context_window_tokens`, which no code outside `config.ts` reads |
| `TELEGRAM_OWNER_CHAT_IDS` | CSV of owner chat IDs for owner-only features; falls back to the allowed user IDs |

### Read directly from `process.env`

| Variable | Where | Meaning |
|---|---|---|
| `KROT_CODEX_APPROVALS` | `codex/approval-mode.ts` | `1` turns on approval cards (`approvalPolicy: on-request`) unless `KROT_CODEX_APPROVAL_MODE=never`; otherwise `never` |
| `KROT_CODEX_AGENT_NAME` | `codex/server.ts` | agent name in status, greetings and exports (default `Codex`) |
| `KROT_CODEX_MODEL` | `codex/server.ts` | default Codex model; `/cc model` overrides it per conversation |
| `KROT_CODEX_PROXY` | `codex/server.ts` | absolute path to a relay that connects to a separate app-server ([plugin/docs/root-backend.md](../plugin/docs/root-backend.md)) |
| `KROT_CODEX_POLICY_TOKEN` | `codex/server.ts` | token for policy cards from the YAML permission hook ([plugin/docs/claude-compatibility.md](../plugin/docs/claude-compatibility.md)) |
| `KROT_CODEX_PARALLEL` | `codex/parallel.ts` | `1` turns on parallel side threads |
| `KROT_CODEX_MAX_PARALLEL` | `codex/parallel.ts` | maximum threads at once, main included (1 to 8, default 2) |
| `KROT_CODEX_CORRECTION_WORDS` | `codex/parallel.ts` | CSV of words that mark a message as a correction of the main task |
| `KROT_CODEX_SIDE_REPLY` | `codex/server.ts` | `1` turns on the older one-off side replies |
| `KROT_ACK_REACTION` | `codex/reactions.ts` | `off` or unset (the default, also for an upgraded install whose `plugin/.env` lacks the variable): no automatic 👀 on inbound owner messages, nor on the legacy `/hooks/react` receipt (the installer writes `off` for a fresh install); `eyes`, set explicitly: 👀 on every inbound message, as in older versions. Typing and the status bubble do not change; `doctor` shows it |
| `KROT_REACTION_PALETTE` | `codex/reactions.ts` | comma-separated emoji (up to 10) the agent may react with through `telegram_action` `react`: only on an inbound owner message, one per message, each a Telegram reaction emoji (checked at startup). Default `👍,❤,🔥,🎉,😁,🤔,👏,🙏,💯,🤝` |
| `KROT_FORMAT_REMINDER` | `codex/format-reminder.ts` | `on` (default, also when unset) adds the short Telegram format reminder to every owner turn; `off` drops it; any other value stops the bridge at start |
| `KROT_ERROR_LOG_DAYS` | `codex/error-log.ts` | days of the error journal `<state dir>/errors-YYYY-MM-DD.jsonl` to keep: every warn/error log line as one redacted JSON line, one file per UTC day; default 14, values below 7 count as 7, anything else not a whole number as 14; a 50 MB total cap drops the oldest day first, never today; `/doctor` shows the counts for 24 hours and 7 days and the last 5 |
| `KROT_MENU_COMMANDS` | `codex/commands.ts` | CSV of commands for the Telegram «/» menu, in order (default `new,stop,status,goal,compact,cc,doctor,help`); a listed command the build does not register is skipped; unlisted commands still work and stay in `/help` |
| `KROT_AGENT_WEBHOOK_LISTEN` | `codex/agent-webhook.ts` | `host:port` of the inter-agent webhook; unset keeps it off |
| `KROT_AGENT_WEBHOOK_TOKEN` | `codex/agent-webhook.ts` | bearer token the sending agents must present |
| `KROT_AGENT_WEBHOOK_ALLOW_IPS` | `codex/agent-webhook.ts` | CSV of source IPs allowed to call the webhook; with the token set, both must pass |
| `KROT_CODEX_SELF_RESTART` | `codex/server.ts` | `1` allows an owner-requested restart (Linux, under systemd) |
| `KROT_CODEX_COMMANDS_DIR` | `codex/server.ts` | folder with custom prompt commands for `/cc <name>` |
| `KROT_UPDATE_REMOTE` | `codex/doctor-command.ts` | Git remote where `/doctor` looks up the branch ref with `git ls-remote` to compare it with the installed commit; default `public` if present, else `origin` |
| `KROT_UPDATE_BRANCH` | `codex/doctor-command.ts` | branch of that remote `/doctor` compares with; default `main` |
| `KROT_AUTO_UPDATE` | `codex/auto-update.ts` | `1` arms the automatic update timer; any other value or unset leaves it off (`/cc update` still checks on demand) |
| `KROT_AUTO_UPDATE_HOURS` | `codex/auto-update.ts` | hours between automatic update checks; default 6, at least 1 |
| `KROT_CODEX_LEARNING` | `codex/server.ts` | `1` turns on learning memory and `/memory` ([plugin/docs/learning.md](../plugin/docs/learning.md)) |
| `KROT_CODEX_LEARNING_INTERVAL` | `codex/server.ts` | turns between background reviews (1 to 30, default 10) |
| `KROT_CODEX_LEARNING_AUTO_SAVE` | `codex/server.ts` | `1` saves learning suggestions as approved without waiting for `/memory approve` |
| `KROT_CODEX_LEARNING_MODEL` | `codex/server.ts` | model for the background review |
| `ASK_GUARD_ENABLED`, `ASK_GUARD_MODE` | `config.ts` | ask-guard kill switch and mode (default advisory) |
| `LOG_LEVEL` | `log.ts` | log level; logs go to stderr (the systemd journal) |

### What Codex receives

The app-server child gets only the variables matching the `codexEnvironment` allowlist in `codex/server.ts`:

- `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`,
- `LANG`, `LC_*`, `TERM`, `TMPDIR` / `TEMP` / `TMP`,
- `CODEX_HOME`, `GH_CONFIG_DIR`,
- `XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`,
- Windows system variables.

With risky mode it also gets `KROT_CODEX_APPROVAL_MODE=risky`. The bot token, the Groq key and webhook tokens never reach Codex.
