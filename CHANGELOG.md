# Changelog

Fork of Krotov-plugin by Pavel Krotov (Apache-2.0, see [NOTICE](NOTICE)); fork point
upstream `bb1d1ce`. Per-commit details for the first changes: [CHANGES.md](CHANGES.md).

## Unreleased

- Masking sees exactly what the reader sees: messages and edits leave the bridge as the text Telegram shows plus its formatting beside it, never as HTML or Markdown. A registered value split by formatting, written with character codes or hidden in a link target is masked in the shown text, and the formatting around it is kept. A link whose label or target held a value arrives as its masked label, not clickable.
- Tables now arrive as formatted text: a reply with a table, a formula or another Rich-only element goes as a normal formatted message, the table as an aligned monospace block (formatting inside cells is shown as plain text). Rich Message edits go as text edits. The `richMessages` config block is still read but has no effect.
- A reply cut into several messages is saved once as its masked shown text with the cut positions. After a restart it continues where it stopped: a value registered meanwhile is masked even when its first half already went out, and the saved reply keeps no unmasked value. If Telegram refuses the formatting of a message, the same text goes once more without it. A reply that was being delivered at the moment of the upgrade may stop early; the bridge then says «Часть ответа могла не дойти после обновления. Попроси повторить.»
- A reply held back by a Telegram flood wait is queued as one entry with its masked shown text, not message by message. A value registered while it waits is masked even when its first half already went out, and cutting the reply again never pushes another queued reply out. Replies queued by the previous version are joined into one entry per reply and masked on the first start; the queue file then keeps no unmasked value.
- Widgets arrive as text: `send_component` sends the text version of a chart, graph or card instead of an interactive widget.
- Guest answers, photo and document captions and the widget caption are masked in the shown text too, and a value registered while a send waits for a rate-limit retry is masked in the retried request. A guest file answer whose caption masking grows past 1024 characters is refused before the file is uploaded.
- Multi-user Codex starts in fresh, private role-home generations and carries over eligible thread history. A separate Bun process retires old login copies and generations. `/doctor` lists generations it could not safely remove.
  - History that cannot be read (for example a file without read permission) no longer gets lost: the old folder is kept, the import is retried at the next start, and `/doctor` names the folder.
  - The cleanup process removes only the old folders its bridge listed under the token lock and stops if that bridge is gone, so it can never touch a home built by a newer bridge.
  - The links and sockets Codex itself creates in a home on each start are removed, so old generations no longer pile up in quarantine with extra login copies. `/doctor` shows how many folders are in quarantine.
  - The hook proof is saved as one exclusive file per home hash (`<role>.hook-proof-<hash>.json`) and is never written through a planted link.
  - The generation marker (`complete.json`) and the hook proof are written to a temporary file, synced to disk and then linked into place, so a crash or a full disk never leaves a half-written one. Imported chat files and their folders are synced to disk before the marker appears.
  - Cleanup stops when any generation marker is damaged or names a missing generation: no generation folder is removed, old login copies are still removed, and `/doctor` names the folder. Chats in a damaged generation are still copied into the new home.
  - `/doctor` shows damaged generation paths and the boot guard warning before verbose journal entries.
  - A hook proof that passed but could not be saved no longer disables the role: `/doctor` shows a separate line and the proof runs again at the next start. A broken proof file is ignored and cleaned up.
  - Multi-user mode refuses to start, with a clear message, when the state folder's file system does not support hard links. The message now reaches the console and the owner notice, and the bridge stops as for a setup error instead of restarting.
  - The startup console shows the hard-link cause and remediation before the state path so both fit even with long paths.
  - A folder whose import must be retried is never cleaned up, even after its own marker is lost: the next start copies its chats, and each new marker keeps naming it until a start has copied it completely.
  - Rollback to v0.5: chats created after the upgrade live in `codex-public/generations/` and v0.5 does not see them; upgrading again does not import what v0.5 wrote during the rollback.
- Bridge updates and boot recovery share a kernel lock per Git checkout, so a live updater cannot lose its lock to age-based takeover.
- The boot guard keeps the update lock to itself: a git or bun process left running after it no longer blocks the next recovery. `/update` says when `flock` is missing or the lock cannot be taken, instead of reporting an update in progress.
- Refreshing the installed boot guard keeps its file mode at `0600`.
- A reply whose shown text joins a registered value across markup (`MA**SK**ME`) is planned, queued, previewed and sent as its masked plain text, so no saved plan, outbox entry or draft picture keeps the value. A message that masking grows past Telegram's limit is refused before the request and goes through the split plain fallback instead of being lost. Resumed plain fallbacks mask a token across their saved cuts while keeping their receipts. Rich Message edits and the key spike's fixed texts go through the safe wrapper; rich sends and edits report the Markdown they sent, and an edit updates the message's preview.
- Telegram render diagnostics use the redacted document body for previews, match deferred replies by outbox UUID, and atomically remove legacy history excerpts on load. Corrupt history is moved aside with a warning.
- Plain-text fallbacks mask a token that dropping the HTML tags exposes, in the sent reply and in its preview. Render diagnostics record the document body the outbox actually uploaded and a resumed plain piece that went as a document. Render history is never moved aside or rewritten after it changed on disk since it was read, and no save replaces a corrupt history file until it is moved aside.
- Outbound redaction has one choke point: the safe Telegram wrapper masks each final message, reports the text and format it actually sent, and every render record (diffs, previews, deferred texts and documents) keeps only that. A plain fallback masks the whole plain text before cutting it into messages, so a cut no longer splits a token or separates it from its `Bearer` prefix; a reply whose visible text still holds a secret across an HTML cut goes as that masked plain fallback, and an HTML message whose visible text holds one goes masked as plain text. Secrets registered after start are masked in their escaped HTML forms too. A render history that exists but cannot be read blocks saves until it can be read.
- Codex Brain saves direct owner instructions from text or transcribed voice in private chat. Optional save notices (`KROT_BRAIN_SAVE_NOTICE=on`) give a `/memory forget <id>` command for each shown entry.
- `/memory forget <id>` deletes immediately in Brain and legacy learning. Brain keeps its revision check. `/memory pending` shows text commands by default, and `KROT_BRAIN_REVIEW_BUTTONS=on` enables review and page buttons.
- Text `/memory approve <id>` refuses updates to facts whose revision changed after the proposal was created.
- Typed and transcribed voice replies to the bot's own messages count as direct owner input. Replies that reference forwarded or foreign content stay non-direct.

## Install by link and `/doctor tests`

- Added [AGENT_INSTALL.md](AGENT_INSTALL.md): a step-by-step install guide for a Codex agent given the repository link (prerequisites, clone, `./install.sh`, `bun test`, `/doctor tests`, report to the owner). Both READMEs link it.
- Added `/doctor tests`: a short smoke set (settings parse, Telegram `getMe` for the expected bot, Codex App Server handshake, hooks pack, writable state directory) with pass or fail per check; secrets are masked.

## Automatic update

- Added opt-in automatic update (`KROT_AUTO_UPDATE=1`, every `KROT_AUTO_UPDATE_HOURS`, default 6) and the owner command `/cc update`: a new fast-forward commit is checked in a staged copy (tests and doctor) and applied only while the bridge is idle. After its health mark a new commit stays on probation for 10 minutes; a third crash rolls it back. A rolled-back commit is marked bad and never installed automatically again. `/doctor` shows the setting, the current commit, the last update attempt and the bad commits. [Automatic update](plugin/docs/install.md#automatic-update).

## Usage analytics

- Added the owner command `/usage` and a local JSON export for token trends and observed subscription quota. [Usage analytics](docs/usage-analytics.md).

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
