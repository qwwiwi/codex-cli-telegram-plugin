# Changelog

Fork of Krotov-plugin by Pavel Krotov (Apache-2.0, see [NOTICE](NOTICE)); fork point
upstream `bb1d1ce`. Per-commit details for the first changes: [CHANGES.md](CHANGES.md).

## Unreleased

## v0.6.4 – 2026-12-22

[Release notes in English and Russian](docs/releases/v0.6.4.md).

- Voice messages can be transcribed through Loore, now the recommended service: set
  `LOORE_API_KEY` (an agent key, `loore_live_…`). `voice.provider` gained `auto` (the new
  default: Loore when its key is set, otherwise Groq) and `loore`. A Groq setup needs no
  change, unless the bridge already has `LOORE_API_KEY` in its environment: then `auto`
  picks Loore, and `"provider": "groq"` keeps Groq. A failed request is never retried or
  sent to the other service. A voice whose steer is refused is not transcribed (and paid
  for) a second time, and a failed Loore answer or file download is logged without the
  response body or the exception text.

- Off by default: the owner can let the agent of one Linux user own its guard. Root lists the
  uid in `/etc/codex/hooks/self-managed` (same trust rules as `instructions-self-edit`; a
  missing, malformed or untrusted file lists nobody). For a listed user the managed launcher
  runs that user's own copy of the bundle, `~/.config/krotov-plugin/codex-hooks.js` in the
  home the passwd database names (never `HOME` or `CODEX_HOME`), when it is a regular file of
  that user, not writable by group or others, below directories of the same kind; a copy
  that crashes, hangs, prints too much or answers anything outside the event's contract falls
  back to the managed bundle in the same run. A listed user is served in full also when
  `bridge-uid` names another user. Being listed includes editing the user's own `AGENTS.md`. **This removes a protection:**
  for a listed user the guard is not a security boundary, and the bridge journal and
  `/doctor` say so. Users who are not listed get the same answers from the same bundle (while
  the switch file exists, a hook run also reads it and the launcher's deadline for a
  PreToolUse run is one second shorter), and a listed user cannot change what runs for
  anybody else. The launcher
  `/etc/codex/hooks/run` and the bundle change. An existing installation keeps working with
  the launcher it has as long as there is no switch file; before you create the file, run
  `./install.sh --hooks` and the `sudo` line it prints. Read [the risk, the steps and the rollback](codex-hooks/README.md#letting-one-agent-own-its-guard-self-managed)
  first.

- The owner can let the agent of one Linux user edit its own `AGENTS.md` and
  `AGENTS.override.md`: root lists the uid in `/etc/codex/hooks/instructions-self-edit`.
  Without that file, or when it is malformed, a symlink or not root's, the files stay
  locked as before; deleting the file switches it off. For a listed user the guard changes
  one answer: a command or patch that names one of those two regular files by its exact
  path is allowed. The Codex home as a whole, globs, recursive commands and a symlinked
  `AGENTS.md` stay denied, and the switch adds no deny. The hooks, the switch and other
  users' files are protected by root ownership and file permissions, not by this check.
  Only the managed install pins the switch's directory; a user-level install reads it
  from its caller's environment. `/doctor` and bridge startup no longer ask for
  `chattr +i` for a listed user. A
  prompt-injected agent can then rewrite its own rules, and the change survives
  restarts: read [the risk, install and rollback](codex-hooks/README.md#letting-one-agent-edit-its-own-instruction-files)
  first.

- `./update.sh` also upgrades Codex CLI installations managed by npm in the user's
  home directory, even when the bridge is current. Use `--no-codex-update` to skip it.
  The updated CLI supplies new models in **/cc → Модель** after a restart. The
  installer, updater and `/doctor` warn below Codex CLI 0.177.1.
- When full access is refused at startup, the owner gets one Telegram message with
  the reason and the fix commands. Before, only the journal had a line (#36).
- The bridge runs one trivial command through the Codex sandbox at startup and in
  `/doctor`, and reports a sandbox that cannot execute, with an AppArmor fix for
  Ubuntu 24.04. The fix is for the `bwrap` Codex really runs: the system one on `PATH`
  first, the bundled copy second. A `bwrap` that its group or everyone can replace gets
  no profile line (#36).
- `./update.sh` and `./install.sh` end with a banner, the exact `sudo install` line
  and exit code 3 when the root-owned guards do not work: files from another release, a
  missing or not root-owned file, a failed self-test (#36).
- **First update from v0.6.3 or older:** the old `update.sh` cannot print that banner. The
  new doctor it runs shows a notice instead: run `./update.sh` once more (#36).
- A `/etc/codex/requirements.toml` edited by an administrator is never in the printed `sudo`
  line; the installer asks to compare it by hand. If the bridge user cannot look into
  `/etc/codex`, no `sudo` line is printed at all (#36).
- An install whose hooks are only in `~/.codex/hooks.json` can update again. The doctor in the
  separate copy looked for hooks of that copy and refused the update; now it checks the hooks of the
  installed checkout, also when the old `update.sh` or the old automatic update starts it (#38).
- Every start logs the effective sandbox. `/doctor` no longer suggests the
  nonexistent `./install.sh --full-access` (#36).

## v0.6.3 – 2026-11-29

[Release notes in English and Russian](docs/releases/v0.6.3.md).

- A forwarded post keeps its origin: the channel, chat or person it came from,
  the original date, the author signature and a link to the original post when
  Telegram provides one.
- Codex also receives the rest of the forward's Telegram metadata: formatting
  entities, quotes, media details and album grouping.
- A follow-up question about a forward stays with that forward, whether it comes
  as text, a caption, a reply to the post or a voice message. "The last one"
  picks the newest forward when several came in.
- A discussion of a forwarded post runs as a read-only guest thread, without
  approvals, chat tools or owner tools, also after a restart.
- Forward discussions open only if the bridge verifies the permission hook at
  startup. They are disabled under the root relay.
- Threads with an unknown role are denied tool access while the bridge is
  starting or stopping. Guest threads are recorded in a separate store.
- If the discussion of a forward can no longer be opened, the bridge asks you to
  forward the post again.

## v0.6.2 – 2026-11-28

[Release notes in English and Russian](docs/releases/v0.6.2.md).

- A word added to the masking list after a reply was prepared is now masked in
  the saved queue and in each outgoing reply message.
- Documents generated by the reply tool are masked again right before each upload
  attempt. Queued final-reply documents are masked when queued and checked again
  as the queue prepares them for delivery. A check at each upload attempt for
  queued documents is planned in the [roadmap](ROADMAP.md#next-v070).
- A word on the masking list can no longer form across two messages of a reply.
- If a queued reply can't be masked, the queue skips it and continues sending
  other replies.
- The test suite runs faster.
- Removed the old Telegram HTML validator.

## v0.6.1 – 2026-11-28

[Release notes in English and Russian](docs/releases/v0.6.1.md).

- Masking checks exactly the text the reader sees, including values split by
  formatting or written with character codes. Links with a protected value in
  the label or destination become non-clickable. This also applies to edits,
  guest answers, and photo and document captions.
- A reply that spans several messages is saved and queued together. After a
  restart or rate-limit wait, delivery continues from the last sent message
  and masks values registered in the meantime. The bridge also migrates and
  masks existing queued replies on first start. If Telegram rejects formatting,
  the bridge retries once with the same text as plain text.
- Tables arrive as formatted text with aligned monospace columns. Rich Message
  edits become text edits. The `richMessages` setting has no effect.
- `send_component` delivers charts, diagrams, and cards as text.
- `/doctor` shows damaged generation paths and the boot guard warning before
  verbose journal entries.
- If hard links are unavailable, the startup console shows the cause and remedy
  before the state path, so both fit even when the path is long.
- Refreshing the installed boot guard keeps its file permissions at `0600`.
- Known limitation. A value registered after a reply was prepared may stay
  unmasked in the local queue file until the file is next saved.

## v0.6.0 – 2026-11-28

[Release notes in English and Russian](docs/releases/v0.6.0.md).

- Multi-user mode creates fresh Codex homes for members and guests at each start
  and carries over eligible thread history. The bridge keeps history it could
  not copy and retries at the next start. `/doctor` reports copy failures,
  quarantined homes, and damaged generation records that stop cleanup.
- A failed write to the hook-check cache leaves the role available. `/doctor`
  reports the write failure and the bridge repeats the check at the next start.
- Multi-user mode requires hard links in the bridge state directory. If the file
  system lacks support, the console and owner notice explain how to proceed.
- Updates and startup recovery share a lock per checkout. Child processes cannot
  keep the lock after recovery ends. `/update` explains when `flock` is missing or
  the lock cannot be acquired.
- New Telegram reply plans mask values that become visible when formatting is
  removed. Plain-text fallbacks mask across message cuts and split text that
  grows beyond Telegram's limit during masking.
- Render diagnostics use the text or document body sent to Telegram. Opening
  render history removes legacy excerpts and moves corrupt history aside with a
  warning. Editing a Rich Message also updates its preview.

## v0.5.2 – 2026-11-27

- The bridge guard blocks service changes that target the bridge through broad
  `systemctl` selectors. It checks each command in a chain independently.
- Owner voice transcripts in private chat follow the same memory rules as typed
  messages, with no confirmation card. Replies to the bot's own messages can
  count as direct owner input. Replies to forwarded or foreign content cannot
  grant memory write access.
- `/stop` prevents an in-flight transcription from starting a Codex turn after cancellation.
- Memory save notices are off by default. Set `KROT_BRAIN_SAVE_NOTICE=on` for a
  text notice with a `/memory forget <id>` command.
- `/memory forget <id>` deletes immediately in Brain and legacy learning. Brain
  still checks the fact's revision before deleting it.
- `/memory pending` shows text commands by default. Set
  `KROT_BRAIN_REVIEW_BUTTONS=on` for review and page buttons. Text approval
  refuses to overwrite a fact that changed since the proposal was created.

## v0.5.1 – 2026-11-27

[Release notes in English and Russian](docs/releases/v0.5.1.md).

### Fixed

- Staged update tests use a 60 s per-test timeout (`KROT_UPDATE_TEST_TIMEOUT_MS`) (#20).
- `install.sh --service-name`; refuse a service owned by another checkout (#18).
- Inter-agent sender in both header forms; `KROT_AGENT_WEBHOOK_OWNER_NOTICE=full|brief|off` (#17, #21).
- Local-file links render as code without downgrading the reply (#14).
- `/mirror` shows commands only and collapses after the turn (#15).
- Widgets are switched off after Telegram refuses them; `/doctor` shows it (#16).
- `/doctor` warns about MCP servers without automatic approval when approvals are off (#12).
- Known problems: D-Bus inside the workspace-write sandbox (#13).

## v0.5.0 – 2026-11-27

[Release notes in English and Russian](docs/releases/v0.5.0.md).

### Added

- Multi-user roles and chats behind `KROT_MULTIUSER=1`, off by default. The owner
  stays the only person with full access; members and guests are added with
  `/users` (list, add, remove, role, one-time invite code) or `KROT_MEMBER_USER_IDS`,
  and groups are approved with `/chats`. Member and guest messages run in their
  own Codex app-server per role, with a clean settings folder, an allowlist of
  skills and URL-only MCP servers (`public-access.toml`), and a permission hook
  (`--thread-role`) that denies every tool call from their threads. The bridge
  refuses to start in this mode until the hook, the policy token and
  `KROT_PUBLIC_WORKSPACE_ROOT` are set and each role passes a live hook check.
  Their exchanges are journalled in Brain as foreign and never enter owner memory.
  [Setup](plugin/docs/claude-compatibility.md)
- Render "eyes": after every reply the bridge compares what Telegram shows with
  the model's text (raw markup, broken HTML, a reply sent as a file, a block split
  across messages). The next turn gets one short note, the `render_preview` tool
  shows a Telegram-like picture of a reply or a draft, and `/doctor` lists the last
  render diffs. The history file keeps metadata only, never reply text.
- `/doctor tests`: a short smoke set (settings parse, Telegram `getMe` for the
  expected bot, Codex App Server handshake, hooks pack, writable state directory)
  with pass or fail per check; secrets are masked.
- Install by link: [AGENT_INSTALL.md](AGENT_INSTALL.md) walks a Codex agent from the
  repository link to a tested install and a report to the owner. Both READMEs link it.
- Automatic self-update, off by default (`KROT_AUTO_UPDATE=1`, every
  `KROT_AUTO_UPDATE_HOURS`, default 6), and the owner command `/cc update`. A new
  fast-forward commit is checked in a staged copy (tests and doctor) and applied
  only while the bridge is idle. After its health mark it stays on probation for
  10 minutes; a third crash rolls it back, and a rolled-back commit is never
  installed automatically again. `/doctor` shows the setting, the last attempt and
  the bad commits. [Automatic update](plugin/docs/install.md#automatic-update)
- `/status` and `/doctor` show the prompt-cache share of Codex input.

### Fixed

- Brain: foreign text (forwards, replies to another person's message) stays out of
  owner side threads, and a side reply target is judged by the same provenance rule
  as an incoming message. Member and guest exchanges stay out of the owner's recent
  window and of the handoff scan.
- Compaction and side turns wait while a restart or an update is in progress.
- Multi-user configuration errors stop the bridge with the fatal exit code (78) and
  are printed.

## v0.4.0 – 2026-11-27

[Release notes in English and Russian](docs/releases/v0.4.0.md).

### Added

- Full access in approval mode `never` requires verified system-wide managed hooks.
  Run `./install.sh --hooks` as the dedicated bridge user, run the printed
  `sudo install …` line as an administrator, then rerun the installer and check
  `/doctor`. The hooks protect `AGENTS.md` and `AGENTS.override.md` in Codex home.
- Codex Brain stores owner facts and open tasks in the private memory directory.
  Forwarded and foreign input is isolated from owner memory. PreCompact saves a
  handoff before compaction, and the SessionStart hook sets its additional context limit
  to 6,000. Open `/memory` to inspect or manage the store.
- `/usage` shows local token trends for 1, 7 or 30 days, and the analytics
  script exports JSON. [Usage analytics](docs/usage-analytics.md) · [#9](https://github.com/qwwiwi/codex-cli-telegram-plugin/pull/9)
- Fresh installations with Brain off default to native Codex memories for the
  local backend when Codex has no explicit setting. `--no-memories` skips the
  default. [Native memory settings](plugin/docs/install.md#native-codex-memories) · [#10](https://github.com/qwwiwi/codex-cli-telegram-plugin/pull/10)

### Fixed

- Telegram retries recheck the bot-wide cooldown before sending, including when
  another request extends the pause during a retry. [#4](https://github.com/qwwiwi/codex-cli-telegram-plugin/issues/4)
- Telegram reply splitting preserves tag, entity and text boundaries. The
  bridge migrates saved legacy queue entries before replay, redacting across
  old chunk cuts and preserving delivery receipts. [#7](https://github.com/qwwiwi/codex-cli-telegram-plugin/issues/7)

## v0.3.1.1

Fix release on top of v0.3.1. Release notes: [docs/releases/v0.3.1.1.md](docs/releases/v0.3.1.1.md).

### Fixed

- Paragraphs are preserved in long replies. Plain prose goes as Telegram HTML with the
  empty line between paragraphs kept; a Rich Message is used only for Markdown that only
  Telegram renders (a table, math, a task list, `<details>`, a footnote). Long HTML
  replies are split on tag and entity boundaries within Telegram's parsed length, and
  owner-requested edits are rendered as HTML too.
- Inter-agent messages show their real sender, marked verified or unverified. The sender
  comes from `fromAgent` or the `X-From-Agent` header (verified), else from a leading
  `[Inter-agent от <sender> → <recipient>]` line (shown as «не подтверждён»,
  unverified), else `unknown`; `agentId` is no longer used for display. The
  verification survives restarts and is carried into the Codex turn, the side prompt,
  the recovery notice and the final reply.
- Parallel replies without false "parallel stream" errors: replies no longer stall behind
  status edits and the HUD card. Owner replies get their own send queue and reserved
  slots of the per-chat minute budget, status edits leave room for sends, the HUD card
  move skips stale refreshes, and a queue notice is sent only to a message that still
  waits and is cancelled on pickup.
- Secrets are redacted in the source text before HTML rendering on the reply and edit
  paths, and in queued and replayed messages: saved reply parts from an older outbox are
  joined, redacted and re-split on load, so a secret cut across two parts is masked
  before replay.
- Link-preserving fallback: when Telegram refuses a part's HTML, the plain-text fallback
  keeps link destinations after their text («text (url)») while the part fits Telegram's
  limit, instead of escaping the whole HTML.
- A refused diagram is sent as a numbered flow instead of raw node kinds and index pairs.

### Known limitations

- See [issue #7](https://github.com/qwwiwi/codex-cli-telegram-plugin/issues/7).

## v0.1.0 – 2026-11-26

First public release.

### Added

- Parallel side threads (`KROT_CODEX_PARALLEL=1`): a message that arrives while a task
  runs is answered in a side thread. `KROT_CODEX_MAX_PARALLEL` sets the total, 1 to 8
  threads with the main one, so up to 7 side threads; default 2. Side threads fork
  from the main thread at its last finished turn so they can reuse its prompt cache
  (hit rate not measured yet); when Codex refuses a fork, the bridge starts a fresh
  thread. (`3d3c50a`, `027d394`,
  `34aa9a5`, `2cc9e05`)
- Agent webhook (`KROT_AGENT_WEBHOOK_LISTEN`, `KROT_AGENT_WEBHOOK_TOKEN`,
  `KROT_AGENT_WEBHOOK_ALLOW_IPS`): other agents send messages over HTTP; a token, an IP
  allowlist or both are required. Agent turns run under a restricted policy:
  workspace-write sandbox, no approvals, no owner state, memory, attachments or bridge
  restart. Each queued input keeps its origin (owner or agent) across restarts; a lost
  agent message is kept as a dead letter. (`49c29de`, `730f8fd`, `9c05134`, `e746bae`,
  `d6deb45`, `2cc9e05`)
- Codex limits line in the HUD, shown as the used percent, weekly window first, with
  the weekly reset time. (`23d1804`, `92e2d25`)
- Cached share of the last turn's input in the HUD («кеш N%»). (`027d394`)
- Autonomous sandbox mode `KROT_CODEX_SANDBOX=danger-full-access`. (`9ead1f9`)
- `GH_CONFIG_DIR` and `GBRAIN_BEARER` (bearer token for HTTP MCP servers) passed to
  Codex. (`26462e1`, `49c29de`)
- Docs: English and Russian README, `docs/ARCHITECTURE.md`, `NOTICE`, MCP server setup
  in `plugin/docs/install.md`, this changelog and `ROADMAP.md`.

### Changed

- The HUD card moves under each accepted owner message, so it sits above the reply;
  turn end and side-thread end only refresh it in place. Concurrent replies share one
  wait for the card move. (`de24369`, `064ba09`, `7acff76`)
- The bot deletes its own "pinned a message" service lines after HUD re-pins.
  (`88d5a1c`)

### Inherited from upstream, documented

- Codex subagents (`multi_agent_v2`): approval requests from child threads go to the
  owner as Telegram cards. Comes from the upstream fork point; kept and documented in
  this release.
