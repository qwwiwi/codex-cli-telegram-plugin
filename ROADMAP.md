# Roadmap

## Done in v0.1.0

- **Parallel side threads.** With `KROT_CODEX_PARALLEL=1`, a new message that arrives
  while a task runs gets its own side thread instead of waiting. Up to 7 side threads
  next to the main one (`KROT_CODEX_MAX_PARALLEL`, 1 to 8 threads in total, default 2).
- **Prompt-cache friendly thread fork.** Side threads fork from the main thread at its
  last finished turn so they can reuse its prompt cache (hit rate not measured yet). If
  Codex refuses a fork, the bridge starts a fresh thread.
- **HUD context card over the answer.** The pinned card with context use, model and
  limits moves under each new owner message, so it sits right above the reply. The
  card also shows the cached share of the last turn's input.
- **Limits as used percent.** The HUD shows how much of each Codex limit window is
  spent, weekly window first, with the weekly reset time.
- **Agent webhook.** Other agents can send a message over HTTP
  (`KROT_AGENT_WEBHOOK_LISTEN`, token and/or IP allowlist required). Their turns run
  under a restricted policy: workspace-write sandbox, no approvals, no access to owner
  state, memory, attachments or bridge restart.
- **MCP wiring documented.** How to connect any MCP server through Codex's own
  config and pass its token: [plugin/docs/install.md](plugin/docs/install.md#mcp-servers).
- Smaller: autonomous sandbox mode (`KROT_CODEX_SANDBOX`), `GH_CONFIG_DIR` passed to
  Codex, the bot deletes its own "pinned a message" service lines.

## Inherited from upstream, documented

- **Codex subagents.** With Codex's `multi_agent_v2` feature on, approval requests from
  subagent (child) threads reach the owner as Telegram cards. This comes from the
  upstream fork point; v0.1.0 keeps it and documents it.

## Done since

See [CHANGELOG.md](CHANGELOG.md) for release details. The v0.2.0 and v0.3 changes were bundled in v0.3.1.

- **v0.2.0** added Telegram widgets, made autonomous operation the default, and documented known Codex issues.
- **v0.3** improved reply formatting and added reaction controls and bot diagnostics.
- **v0.3.1** added model and reasoning buttons, an error journal, and status cards for side threads and queued requests.
- **v0.3.1.1** preserved paragraphs in long replies, verified webhook senders, and improved parallel reply delivery.
- **v0.4.0** added memory tools, usage reports, and managed hooks for full-access mode, and improved reply splitting.
- **v0.5.0** added optional multi-user access and automatic updates, reply rendering diagnostics, and prompt-cache share in status and diagnostics.
- **v0.5.1** disabled widgets when Telegram refused them and improved update checks, service setup, and diagnostics.
- **v0.5.2** simplified voice input and memory review, and blocked commands that would change the bridge service through broad selectors.
- **v0.6.0** improved multi-user history recovery, coordinated updates with startup recovery, and strengthened masking in plain-text fallbacks.
- **v0.6.1** improved masking and resumable delivery, and switched tables and widgets to formatted text.
- **v0.6.2** refreshed masking for queued replies and handled values that span message boundaries.
- **v0.6.3** kept the origin and Telegram metadata of forwarded posts and kept follow-up questions with their forward.
- **v0.6.4** added voice transcription through Loore, upgraded Codex CLI together with the bridge, and made sandbox and hook problems visible at startup.

## Next (v0.7.0)

- **Measured cache hit rate.** Measure how often side threads and new turns hit the
  prompt cache over time.
  Done when: the bridge logs whether each turn hit the prompt cache and shows the percentage of turns with a hit in the status card, separately for main and side threads.
- **Mask final-reply documents on upload.** Apply the current masking list to queued final-reply documents right before each upload attempt.
  Done when: a value added after the document enters the send pipeline is masked in the upload, including on retry.
- **Native Telegram tables and widgets.** Restore native delivery if Telegram accepts them again.
  Done when: a live bot sends a native table and a native widget successfully, and each has a text fallback when Telegram refuses it.
- **Live Telegram entity delivery.** Verify formatting in a split reply and when editing a previously sent rich message.
  Done when: bold text, a clickable link, and an emoji render correctly at a message boundary, and editing an old rich message produces the expected formatted text.
