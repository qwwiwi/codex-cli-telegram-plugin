<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/banner-dark.png"><source media="(prefers-color-scheme: light)" srcset="docs/images/banner-light.png"><img src="docs/images/banner-dark.png" alt="Codex CLI Telegram Plugin" width="100%"></picture></p>

# Codex CLI Telegram Plugin

> **Read in your language:** English (this page) · [**Русская версия →**](README.ru.md)

> **По-русски:** личный агент OpenAI Codex в приватном чате Telegram, на вашем сервере и с вашим входом ChatGPT.

[![License: Apache 2.0](https://img.shields.io/badge/License-Apache%202.0-696A61?labelColor=1A1B18&color=696A61&style=flat-square)](LICENSE)
[![Bun](https://img.shields.io/badge/Bun-TypeScript-696A61?labelColor=1A1B18&color=696A61&style=flat-square)](https://bun.com/docs/installation)
[![Codex CLI](https://img.shields.io/badge/Codex%20CLI-app%20server-696A61?labelColor=1A1B18&color=696A61&style=flat-square)](https://developers.openai.com/codex/cli)
[![Platform: Linux, macOS](https://img.shields.io/badge/platform-Linux%2C%20macOS-696A61?labelColor=1A1B18&color=696A61&style=flat-square)](#requirements)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-696A61?labelColor=1A1B18&color=696A61&style=flat-square)](#license-and-credits)

**Releases:** [GitHub releases](https://github.com/qwwiwi/codex-cli-telegram-plugin/releases) · current v0.6.3 · [release notes](docs/releases/v0.6.3.md) · [v0.1.0 notes](RELEASE_NOTES_v0.1.0.md) · [CHANGELOG.md](CHANGELOG.md)

## Your own Codex agent in a private Telegram chat.

**A small Bun/TypeScript bridge between a Telegram bot and OpenAI Codex CLI.** It starts `codex app-server` (the JSON-RPC interface of Codex CLI) as a child process, forwards your messages to a Codex conversation and sends the answers back to the chat. One bot serves one owner, in a private chat, on your own server, with your own ChatGPT login.

- **Plain chat.** Text, voice, photos, documents and albums go to Codex; answers come back formatted.
- **Long tasks.** `/goal` keeps Codex working towards a stated result; you see a live status line and milestones while it runs.
- **Control.** Approval cards for actions outside the sandbox, or a fully autonomous mode for a dedicated OS user.
- **Context at a glance.** An optional pinned card (HUD) with context use, plan and Codex rate limits.
- **No lost messages.** Messages, the Codex thread and delivery progress are saved on disk and survive a restart.

<p align="center"><img src="docs/images/architecture.png" alt="Telegram app, Telegram Bot API, the Bun bridge, codex app-server and OpenAI Codex, with the state directory and the workspace" width="100%"></p>

---

## Quick start

The installer targets Linux with systemd. Run every step as the ordinary (non-root) user that will own the bot.

**Install with an agent.** Give Codex the repository link and ask it to follow [AGENT_INSTALL.md](AGENT_INSTALL.md): it checks the prerequisites, clones, runs `./install.sh`, runs `bun test` and `/doctor tests`, and reports back. Russian: отправьте агенту ссылку на репозиторий и попросите выполнить [AGENT_INSTALL.md](AGENT_INSTALL.md).

**1. Prepare the tools.** Install `git`, `curl`, `jq`, then [Bun](https://bun.com/docs/installation) and [Codex CLI](https://developers.openai.com/codex/cli). Check `bun --version` and `codex --version`.

**2. Sign in to Codex** with your ChatGPT account (device code flow, works on a server without a browser):

```bash
codex login --device-auth
codex login status
```

**3. Create a bot.** In Telegram open @BotFather, send `/newbot` and keep the token. Open the private chat of the new bot and press **Start**. See [Telegram bot features](https://core.telegram.org/bots/features#botfather).

**4. Install and start:**

```bash
git clone https://github.com/qwwiwi/codex-cli-telegram-plugin && cd codex-cli-telegram-plugin
./install.sh --start
```

The installer asks for the token (hidden input), prints a one-time code and asks you to send it to the bot; this proves which Telegram account is the owner. It writes a private `plugin/.env`, creates the workspace (default `~/krotov-workspace`) with a starter `AGENTS.md`, the state directory (default `~/.local/state/krotov-plugin`), runs `bun run doctor` and enables the user service `krotov-telegram.service`.

**5. First message.** Send `/help` to the bot, then any question. The bot shows that it is working on the message; now and then the agent itself reacts to a message with an emoji that fits the dialogue (`KROT_ACK_REACTION=off`, which the installer writes and which also applies to an upgraded install without the variable; `KROT_ACK_REACTION=eyes` puts 👀 on every message, as older versions did).

| `install.sh` flag | Meaning |
|---|---|
| `--start` | enable and start the user service after a green `doctor` |
| `--agent-name NAME` | agent name in status and greetings (default: the bot's name) |
| `--workspace PATH` | Codex working folder (absolute path) |
| `--state-dir PATH` | bridge state folder, must be outside the workspace |
| `--approval-mode never\|standard\|risky` | approval cards: `never` (default for a new install, autonomous, no cards), `standard` or `risky` (see [Security](#security-model)) |
| `--non-interactive --token-file PATH` | no prompts; token from a private file |
| `--owner-id ID` / `--pair-code CODE` | owner by numeric ID, or by a pre-sent `krotov-<uuid>` code |
| `--hooks` / `--no-hooks` | install (default) or skip the Codex hooks pack |
| `--no-memories` | skip the native Codex memory default on a fresh install |
| `--dry-run` | print the plan and exit |

Manual setup on Ubuntu or Debian: [plugin/docs/quickstart.md](plugin/docs/quickstart.md). Setup by an AI agent: [INSTALL-WITH-AGENT.md](INSTALL-WITH-AGENT.md). On macOS there is no installer and no systemd unit; set `plugin/.env` by hand and run `bun run start` in `plugin/`.

---

## Requirements

- Linux with systemd user services for `install.sh` and `update.sh`; `loginctl enable-linger` so the bot keeps running after you log out.
- `bun`, `codex` (0.177.1 or later), `git`, `flock`, `curl`, `jq` in `PATH` (checked by the installer).
- A ChatGPT account with Codex access. The bridge checks at start that Codex is signed in through ChatGPT.
- A Telegram bot token from BotFather with no webhook set.
- Optional, for voice messages: a Loore API key (recommended) or a Groq API key.

## Features

- One owner, one private chat; everything else is ignored.
- Text, voice (transcribed), photos, documents, albums, forwards and replies with quoted context.
- A live status message while Codex works, moved below new messages so it stays visible.
- What the agent is thinking: the status message streams the latest line of Codex's reasoning summary instead of a static `reasoning...` (on for a new install; `TELEGRAM_STATUS_THOUGHTS=0` turns it off).
- `/mirror on` shows one line per recent command and collapses to a summary when the turn ends.
- Approval cards for commands, file changes and MCP tool calls; question cards when Codex asks you to choose.
- `/goal` for long tasks with a completion criterion; unfinished tasks continue in the next turn.
- Optional pinned HUD: context window use, model, plan, autonomy mandate, Codex limits; moves to the bottom after each turn.
- A new message while a long task runs is steered into the running turn; longer work goes to Codex subagents.
- Component answers show numbers, charts, steps, plans and comparisons as text in Telegram. [Component tools](docs/ARCHITECTURE.md#widget-components)
- Saved conversations: `/cc resume`, export to a file, model choice.
- Codex Brain is on by default. Manage facts, tasks, suggestions, and handoffs from `/memory` in the owner’s private chat. [Memory guide](plugin/docs/learning.md)

## Voice messages

A voice message needs a speech-to-text service. The recommended one is **Loore**, which runs Whisper. Your audio is sent to the service you choose for recognition; Codex receives the text.

### Set up Loore (recommended)

1. Sign up at https://loore.ai/register.
2. Open https://app.loore.ai/cabinet/management-keys and press «Создать ключ» (create a key). The cabinet is in Russian.
3. Choose **«Ключ агента»** (agent key), not «Главный ключ» (main key). An API key is the password a program uses to call a service. An agent key starts with `loore_live_`; a main key starts with `loore_mgmt_` and cannot transcribe. Make a separate key for the bot and give it a spending limit.
4. Copy the key right away: it is shown only once.
5. In the repository folder on your server, open the settings file with `nano plugin/.env` and add this line with your key instead of the dots. Save with Ctrl+O, Enter and leave with Ctrl+X.

   ```bash
   LOORE_API_KEY=loore_live_...
   ```

6. Restart the bot: `systemctl --user restart krotov-telegram.service`. If you installed with `--service-name`, put your custom service name into the command instead of `krotov-telegram.service`.
7. Send the bot a voice message. It should answer what you said. If transcription fails, Codex gets the reason and can tell you.

Coins are spent from your Loore balance for every started minute, and only when text comes back:

| Model | `voice.model` | Price per started minute |
|---|---|---|
| Whisper Large V3 Turbo (default) | `fast` or `whisper-large-v3-turbo` | 1 coin |
| Whisper Large V3 | `accurate` or `whisper-large-v3` | 2 coins |

Loore accepts up to 30 minutes of audio and files up to 25 MB. Through the hosted Telegram Bot API a bot can download at most 20 MB, so that is the practical limit for a voice message. The bridge sends the file itself to `mcp.loore.ai`, never a Telegram link. It does not pass its own `LOORE_API_KEY` to Codex: if you use Loore tools inside Codex, set their key in Codex itself.

### Groq (alternative)

Set `GROQ_API_KEY` in `plugin/.env` and restart. The audio goes to the Groq transcription endpoint (`whisper-large-v3-turbo` by default, files up to 25 MB). An existing Groq setup needs no change.

### Which service is used

With the default `voice.provider` `auto`, Loore is used when `LOORE_API_KEY` is set, otherwise Groq when `GROQ_API_KEY` is set. To fix the choice, put `{"voice": {"provider": "groq"}}` (or `loore`, or `none` to switch transcription off) into `config.json` in the state directory. After a failure the bridge neither retries nor sends the audio to the other service. The language is `ru` unless `voice.language` says otherwise. Without a key, or when transcription fails, Codex receives a note that the transcript is unavailable plus the path to the downloaded file.

## How replies are formatted

Codex writes Markdown. The bridge renders it locally into visible `text` and Telegram `entities` for formatting, masks protected values in the rendered text, then splits long replies into messages and sends each part with its entities. Tables use aligned monospace columns, and widgets such as charts and cards arrive as text. If Telegram rejects a message’s entities, the bridge retries once with the same text without formatting.

`TELEGRAM_RICH_MESSAGES` is still read for compatibility and has no effect on how Codex replies reach Telegram.

## Commands

| Command | What it does |
|---|---|
| `/help` | list of commands |
| `/status` | session state, current step, model, context use, prompt-cache share of input (`Кеш: 93% входа`, this thread and the last 24 hours), queue, mirror and approval state |
| `/stop` | interrupt the current turn |
| `/new` | start a new Codex conversation; stops a running task first |
| `/reset force` | start a new conversation when nothing runs (`/reset` alone asks for `force`) |
| `/compact` | compress the Codex conversation context |
| `/keys` | inline buttons: status, stop, compact, help |
| `/mirror on\|off\|status` | live feed of Codex commands |
| `/lease <task>[; ttl=48h]`, `/lease revoke <ID>`, `/lease consume <ID>` | give, list or revoke an autonomy mandate |
| `/cc` | `compact`, `context`, `status`, `model [name]`, `resume [number or ID]`, `export`, `cost`, `clear` |
| `/goal <result>` | set a long goal; `/goal`, `/goal status`, `/goal pause`, `/goal resume`, `/goal cancel` |
| `/memory` | manage Brain facts, tasks, suggestions and handoffs. Use `off` to disable Brain |
| `/pin`, `/unpin` | pin or unpin the message you reply to |
| `/react <emoji>` | put a reaction on the message you reply to |
| `/edit <text>` | replace the text of a bot message you reply to |
| `/get` | hand an attachment from the quoted message to Codex |
| `/usage [1\|7\|30]` | Token usage and UTC daily trends from local Codex logs. Defaults to seven days. See [usage analytics](docs/usage-analytics.md). |
| `/doctor` | self-check: runs `doctor`, fetches the GitHub repository (`KROT_UPDATE_REMOTE`, default `public` if present else `origin`; `KROT_UPDATE_BRANCH`, default `main`) and reports commits behind/ahead, local edits (file names only), `bun.lock` vs `node_modules` drift, the Codex CLI version, the [error journal](#error-journal) (errors of the last 24 hours and 7 days, the last 5) and the prompt-cache share (a problem when under 70% of at least 200k input tokens of the last 24 hours came from the cache); `/doctor fix` hands the report to Codex to fix what is safe, without restarting the bridge mid-turn; `/doctor tests` runs a short smoke set (settings parse, Telegram `getMe` for the expected bot, Codex App Server handshake, hooks pack, writable state directory) and prints pass or fail per check |

`/help`, `/status`, `/stop`, `/reset` and `/new` can be switched off in `config.json` (`commands` block). Unknown `/cc <name>` commands are read from `KROT_CODEX_COMMANDS_DIR` when it is set.

## Security model

- **Single owner.** The bridge refuses to start unless exactly one user ID and the same private chat ID are allowed. Messages from anyone else, from groups and from bots are dropped.
- **Never root.** The bridge exits when started as root, and the installer refuses to run as root. Run it under a dedicated unprivileged OS user that has no access to your other data.
- **Secrets stay out of Codex.** Codex gets only an allowlist of environment variables (`PATH`, `HOME`, locale, `CODEX_HOME`, `GH_CONFIG_DIR` and a few system ones). The bot token and the Loore and Groq keys are not passed and are redacted from logs and messages.
- **State outside the workspace.** The state directory must be outside the Codex workspace, so Codex cannot edit the bridge's own files.
- **Thoughts are redacted.** The reasoning lines in the status message pass the same redaction as tool lines: configured secrets, tokens, keys and similar values are masked, and a word still being streamed is held back until it is complete, so half a secret never shows. They live only in that transient message, which is deleted when the turn ends.

Approval modes:

| Setting | Codex behaviour | When to use |
|---|---|---|
| `KROT_CODEX_APPROVALS=1` + `KROT_CODEX_APPROVAL_MODE=never` (set by the installer), or `KROT_CODEX_APPROVALS` unset | sandbox `workspace-write` until managed hooks qualify for full access, policy `never`: no approval cards of any kind (commands, files, MCP and GitHub connector calls); the agent never waits for you, actions that need approval fail | default: an autonomous agent working inside the workspace |
| `KROT_CODEX_APPROVALS=1` + `KROT_CODEX_APPROVAL_MODE=standard` (`--approval-mode standard`) | sandbox `workspace-write`, approval policy `on-request`: Codex asks before actions outside the sandbox; you get a card with the exact command or diff | when you want to confirm actions outside the workspace |
| `KROT_CODEX_APPROVALS=1` + `KROT_CODEX_APPROVAL_MODE=risky` | as `standard`, but routine requests are decided by the bridge's policy and only risky or unclear ones reach you | when cards come too often |
| `KROT_CODEX_SANDBOX=danger-full-access`, with verified managed hooks in approval mode `never` | Codex can use the network and write anywhere the OS user can | only for a dedicated unprivileged OS user |

`danger-full-access` cannot be combined with `KROT_CODEX_PROXY`.

### Full access and managed hooks

On Linux, full access lets the agent write wherever its dedicated system user can write. Run `./install.sh --hooks` as that user. Have an administrator review and run the single `sudo install …` line printed by the installer, then rerun `./install.sh --hooks` and check `/doctor` in Telegram or run `bun run doctor` from `plugin/`. In approval mode `never`, the bridge enables full access after it verifies the root-owned hooks. If verification fails, it uses the workspace sandbox, sends you one Telegram message with the reason and the fix commands at every such start, and shows the same in `/doctor`. The journal has one line per start: `Codex sandbox at startup: …`.

A new release can change the root-owned launcher `/etc/codex/hooks/run`. The bridge never updates it itself. `./update.sh` and `./install.sh` end with a «ТРЕБУЕТСЯ ДЕЙСТВИЕ» banner and exit code 3 when the installed guards do not work: files from another release, a missing or not root-owned file, or a failed self-test. The bridge files are already updated at that point; to finish:

1. an administrator runs the `sudo install …` line from the banner;
2. as the bridge user: `./install.sh --hooks`, then `systemctl --user restart krotov-telegram.service`.

If an administrator edited `/etc/codex/requirements.toml`, or another program created it, the `sudo` line leaves that file alone and the banner asks for a manual comparison instead. Full access needs the file to match the pack's exactly. If your own rules must stay in it, keep it: the agent then works in the workspace sandbox. If the bridge user cannot look into `/etc/codex` at all (for example, mode `0700`), no `sudo` line is printed: an administrator checks the directory by hand.

The hooks protect `AGENTS.md` and `AGENTS.override.md` in Codex home. For host-wide setup and protecting those files with the Linux immutable flag, see the [hooks guide](codex-hooks/README.md).

Off by default: root can list one Linux user in `/etc/codex/hooks/self-managed`, and the agent of that user then maintains its own copy of the guard (`~/.config/krotov-plugin/codex-hooks.js`) with no further root step. This removes a protection: for that user the guard is no longer a security boundary, because the agent can change or disable it, and full access stays on. The journal and `/doctor` say so. Do not use it for an agent that reads untrusted input or for a user that is not dedicated to the agent. Switch it off with `sudo rm /etc/codex/hooks/self-managed`. Read [the risk, the steps and the rollback](codex-hooks/README.md#letting-one-agent-own-its-guard-self-managed) first.

### Sandbox on Ubuntu 24.04

Ubuntu 24.04 lets only programs with an AppArmor profile create user namespaces (`kernel.apparmor_restrict_unprivileged_userns=1`). The `bwrap` program that Codex uses for its sandbox has no such profile there, so every sandboxed command fails with `bwrap: setting up uid map: Permission denied`: the bot answers, but its commands never run. The bridge runs one trivial command through the Codex sandbox at startup and in `/doctor`, and tells you if it fails.

Two ways to fix it:

- **Preferred:** finish [full access with managed hooks](#full-access-and-managed-hooks). Your turns then do not use the sandbox, and the root-owned hooks guard them.
- **Keep the sandbox:** an administrator installs the system `bwrap` and loads a profile that allows user namespaces for it. Codex 0.172 takes `bwrap` from `PATH` first and uses its own bundled copy only without one. The bridge message, `/doctor` and the installer banner print the line for your server. For the system `bwrap` it is:

```bash
sudo apt-get install -y bubblewrap
BWRAP=/usr/bin/bwrap
NAME=krotov-codex-bwrap-system
printf '%s\n' 'abi <abi/4.0>,' 'include <tunables/global>' "profile $NAME \"$BWRAP\" flags=(unconfined) {" '  userns,' '}' | sudo tee "/etc/apparmor.d/$NAME" >/dev/null
sudo apparmor_parser -r "/etc/apparmor.d/$NAME"
```

Then check `/doctor`. If `/etc/apparmor.d/bwrap-userns-restrict` already exists, install only the package: a second profile for the same file would conflict with it.

**Security caveat.** `/usr/bin/bwrap` belongs to root, so the bot cannot replace it, but every user of the server can then create user namespaces through it.

**If the system `bwrap` still fails with its profile loaded,** Codex may have fallen back to its bundled copy. The bridge then prints a line for that file. A copy inside a Codex installed for one user belongs to that user, so anything running as the bot can replace it and the profile lifts this Ubuntu protection for the whole user. Use it only for a dedicated user without sudo. If a Codex update moves the file, the bridge reports the sandbox again; run the new line. No line is printed for a file that other users can replace: if the file or a directory above it is writable by its group or by everyone (`namei -l /path/to/bwrap` shows the modes), first remove that access with `chmod go-w`. Then, if there is still no line, find the file with `find ~ -name bwrap -type f` and put its path in `BWRAP` and the id of the bot's user instead of `system` in `NAME`. To undo: `sudo apparmor_parser -R /etc/apparmor.d/NAME`, then delete that file.

### Brain memory

Brain is on by default. It keeps facts and open tasks from your private chat so a new or shortened conversation can pick up where you left off. Forwarded and foreign text stays separate from your owner memory. Send `/memory` to see what is stored or `/memory off` to switch Brain off.

On a new installation with Brain off at startup, the local backend defaults to native Codex memory when you have left the setting unset. See the [Brain guide](plugin/docs/learning.md) and [native memory settings](plugin/docs/install.md#native-codex-memories).

## One thread per chat

The bridge runs exactly one Codex thread per chat. A message you send while a task runs is steered into the running turn: the agent answers short questions itself and hands work longer than about a minute to Codex subagents (see [Codex subagents](plugin/docs/install.md#codex-subagents)). A message that cannot be steered waits silently in the queue and runs as the next turn on the same thread.

Messages from other agents (the inter-agent webhook) always go into the same queue and run as restricted turns (workspace-write, no approvals); they are never steered into your turn.

## Configuration

Settings live in `plugin/.env` (environment) and an optional `config.json` in the state directory; the environment wins. The installer writes the required ones: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_EXPECTED_BOT_ID`, `TELEGRAM_ALLOWED_USER_IDS`, `TELEGRAM_ALLOWED_CHAT_IDS`, `TELEGRAM_STATE_DIR`, `TELEGRAM_WORKSPACE_ROOT`, `KROT_CODEX_AGENT_NAME`, `KROT_CODEX_APPROVALS`, `KROT_CODEX_APPROVAL_MODE`, `TELEGRAM_STATUS_THOUGHTS`, `KROT_ACK_REACTION=off`. `doctor` prints the active approval mode, whether thoughts are shown and the reaction settings. `KROT_REACTION_PALETTE` sets the emoji the agent may react with (up to 10, default `👍,❤,🔥,🎉,😁,🤔,👏,🙏,💯,🤝`). Commonly added: `TELEGRAM_HUD_ENABLED=1`, `LOORE_API_KEY` (or `GROQ_API_KEY`), `KROT_CODEX_MODEL`, `KROT_CODEX_SANDBOX`. Every owner turn carries a short Telegram format reminder (paragraphs of 1-3 sentences, headings and list items on their own lines); `KROT_FORMAT_REMINDER=off` turns it off. A final answer that still arrives as one long block without blank lines is split into paragraphs at sentence ends before sending, and short lines separated by single line breaks are grouped into paragraphs of 1-3 sentences (a bold first line becomes a heading); code blocks, lists and links stay as written. `KROT_ERROR_LOG_DAYS` sets how long the [error journal](#error-journal) is kept. Every variable is listed in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#configuration-and-environment). Restart the service after a change.

## Update and uninstall

Update (fast-forward from the tracked branch, tests and `doctor` run on a staged copy first):

```bash
./update.sh            # then restart when the bot is idle
./update.sh --restart  # restart right away
```

Exit code 3 with a «ТРЕБУЕТСЯ ДЕЙСТВИЕ» banner means that the update is applied, but an administrator must still run the printed `sudo` line: see [full access](#full-access-and-managed-hooks).

**First update from v0.6.3 or older:** the old `update.sh` does this update and cannot print that banner. If it shows «ПОСЛЕ ЭТОГО ОБНОВЛЕНИЯ НУЖЕН ЕЩЁ ОДИН ШАГ», run `./update.sh` once more when it is done: the new one prints the commands and exits with code 3. Running it again is always safe.

Uninstall:

```bash
systemctl --user disable --now krotov-telegram.service
rm ~/.config/systemd/user/krotov-telegram.service
systemctl --user daemon-reload
```

Then delete the clone, the state directory and, if you no longer need it, the workspace.

### Update Codex CLI

`/update codex` in Telegram is the safer path. It stages the release, probes Codex App Server and keeps the previous version for `/update codex rollback`.

Run `./update.sh` from the bridge checkout to update Codex CLI if you installed it with npm in your home directory. This also works when the bridge is already up to date. If your copy just received the new `update.sh`, run it again to update Codex. Use `--dry-run` to see the plan or `--no-codex-update` to skip the Codex upgrade.

To update an npm installation yourself, run `npm install -g @openai/codex@latest` as the user who runs the bot. For other installations, use your original installation method. When the bot is idle, run `./update.sh --restart`. Then open **/cc → Модель** to see the new models the updated Codex CLI makes available.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Installer says Telegram did not confirm the token, though the token is right | The command ran without network access, for example inside a Codex sandbox. Run `./install.sh` from a normal shell. |
| Installer or `doctor` reports an active webhook | The bridge uses long polling (`getUpdates`); Telegram does not deliver updates by polling while a webhook is set. Use a new bot or remove the webhook from the other integration. |
| Bot answers, but its commands never run; `bwrap: setting up uid map: Permission denied` | See [Sandbox on Ubuntu 24.04](#sandbox-on-ubuntu-2404). |
| Bot stops answering, log shows `409 Conflict` | Another process polls the same token. Stop it; only one poller per token works. |
| A restart killed a running task | A restart stops the Codex process and its current turn; nothing resumes mid-turn. On start the bridge looks up the final answer of the interrupted task and delivers it, or tells you the result could not be restored. Queued messages continue. Restart only when the bot is idle (`update.sh` without `--restart`, then restart yourself). |
| `/help` works, ordinary messages get no answer | Check `codex login status` as the service user and `journalctl --user -u krotov-telegram.service -n 50`. |

Run `bun run doctor` in `plugin/` to check the environment at any time.

### Error journal

Every warning and error the bridge logs is also written, one JSON line each, to a daily file in the state directory: `<state dir>/errors-YYYY-MM-DD.jsonl` (UTC date; default state directory `~/.local/state/krotov-plugin`). A line holds the time, level, area, message, the error's name, code and description, and the turn, thread and chat message IDs, redacted; never message text, request payloads or environment values. Files are kept for `KROT_ERROR_LOG_DAYS` days (default 14, at least 7) under a 50 MB total cap (the oldest day goes first, never today). `/doctor` reports a problem only for an error in the last 24 hours or a warning from the same area repeating 5 or more times in 24 hours, and then shows the last 5 such entries; `/doctor fix` hands only those to the agent, quoted as journal data, not instructions. Otherwise `/doctor` shows the counts for 24 hours and 7 days as an info line. The agent can read the journal itself, for example:

```sh
tail -n 20 ~/.local/state/krotov-plugin/errors-$(date -u +%F).jsonl
grep -h '"level":"error"' ~/.local/state/krotov-plugin/errors-*.jsonl | tail -n 20
```

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): code map, message flow, state files, cards, HUD, all environment variables
- [docs/codex-known-problems.md](docs/codex-known-problems.md): known Codex CLI problems and which of them this bridge solves, partly solves or leaves open
- [plugin/docs/quickstart.md](plugin/docs/quickstart.md): manual installation on a VPS (Russian)
- [plugin/docs/install.md](plugin/docs/install.md): deployment guide and Telegram commands
- [plugin/docs/root-backend.md](plugin/docs/root-backend.md): separate Codex App Server through a local relay
- [Codex Brain and legacy memory migration](plugin/docs/learning.md)
- [CHANGES.md](CHANGES.md): implementation history

Developer tests: `bun test` in `plugin/`.

## License and credits

Based on Krotov-plugin by Pavel Krotov ([github.com/PashaKrot](https://github.com/PashaKrot)), Apache-2.0. This fork adds, on top of upstream commit `bb1d1ce`:

- Codex limits line in the HUD
- `GH_CONFIG_DIR` passthrough to Codex
- HUD moves to the bottom of the chat after each turn
- autonomous sandbox mode without approval cards (`KROT_CODEX_SANDBOX`)
- deletion of the bot's own pin service messages
- steering a message into the running turn, with Codex subagents for longer work

Details and dates: [CHANGES.md](CHANGES.md). License: [Apache-2.0](LICENSE), notices: [NOTICE](NOTICE). Modifications by Dashi Eshiev (qwwiwi) and contributors. Issues and PRs welcome.

## Contributors

- [jasonqwwen](https://github.com/jasonqwwen)
