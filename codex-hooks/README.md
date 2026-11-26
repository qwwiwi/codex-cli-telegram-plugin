# Codex hooks pack

Optional hooks for an autonomous Codex agent (approval mode `never`): safety guards in front of
every shell command, a git gate, gbrain memory at session start and on each owner message, and
checks at the end of a turn. Bun scripts, no dependencies beyond the bridge's own checkout.

Install: `./install.sh --hooks` (on by default for a fresh install in mode `never`; `--no-hooks`
skips it), or directly `bun codex-hooks/src/install.ts`. The installer writes the five event
entries into `$CODEX_HOME/hooks.json` (keeping hooks of other tools), creates the switchboard
`~/.config/tyrande/codex-hooks.json` if it is missing and sets `KROT_CODEX_HOOKS=1` in
`plugin/.env`, so `bun run doctor` checks the pack.

**Trust step.** Codex runs a new or changed hook only after its trust is persisted. After
installing, open `codex` in a terminal as the bridge user and trust the hooks; `bun run doctor`
then reports them as trusted. The installer does not write the trust record itself (see below).

## The hooks

Each hook can be switched off in `~/.config/tyrande/codex-hooks.json` (`"enabled": {"recall": false}`).
A broken or missing file means all hooks on. Network hooks have a short timeout (gbrain 3 s,
`gh` 8 s) and fail open with a line in `~/.local/state/tyrande/hooks.log`. The two guards fail
closed: if they crash, the tool call is denied.

| # | id | Event | What it does |
|---|---|---|---|
| 1 | `gbrain-inbox` | SessionStart | gbrain inbox, own tasks and a heartbeat `online`, injected as context |
| 13 | `session-sanity` | SessionStart | `model` set, `approval_policy` not other than `never`, `multi_agent(_v2) = true`, every gbrain server answers, `~/.codex/AGENTS.md` exists; problems + a request to the owner: «запусти /doctor» in the chat |
| 11 | `active-briefs` | SessionStart, first prompt | repos under `~/workspace`, `~/projects` with `brief/BRIEF.md` + `brief/CHECKLIST.md`: «repo – N строк – следующая открытая: R..», cached by mtime |
| 2 | `recall` | UserPromptSubmit | gbrain recall on the owner message, top 5 lines |
| 3 | `correction` | UserPromptSubmit | «не надо», «так не работает», «неправильно», «я же просил»: create `learning/` in the session cwd and ask to record the lesson there |
| 12 | `subagent-nudge` | UserPromptSubmit | research or multi-part ask («параллельно», «изучи», «сравни», 3+ list items or questions): split into subagents |
| 4 | `safety` | PreToolUse | denies `rm -r` on `/`, `~`, a top-level directory or a variable path; force push, remote branch delete, `filter-branch`/`filter-repo`, `reset --hard`/`rebase` on main; DROP/TRUNCATE against a non-local database; `sudo`; `curl \| sh`; printing `.env`, `*.key`, `*.pem`, `~/.secrets/*`, `gbrain.env`, bare `printenv` |
| 5 | `git-gate` | PreToolUse | denies a push to main/master, a push or `gh pr merge` without a green `scripts/check.sh` receipt for the commit, a merge without `--match-head-commit`; a repo without `scripts/check.sh` is reported, not blocked |
| 14a | `main-branch-edit` | PreToolUse | editing a repo that is on main: reminds to branch, once per repo per turn |
| 6 | `secret-warning` | PostToolUse | a token-shaped secret in tool output (the bridge redactor's shapes, `findSecretKinds`): tells the model not to repeat it |
| 7 | `activity-log` | PostToolUse | one JSON line per tool call (tool, cwd, redacted command, exit code; never the output) in `~/.local/state/tyrande/activity.jsonl`, rotated to `.1` at 5 MB |
| 8 | `hanging-prs` | Stop | own open PRs (`gh search prs --author @me`) older than 2 h: finish or merge; at most once per 2 h |
| 9 | `done-evidence` | Stop | «готово / сделано / done» while the turn ran tools but no test or check command: return for evidence |
| 14b | `dirty-repo` | Stop | a repo touched this turn has uncommitted changes or unpushed commits: commit, push, open a PR |
| 10 | `turn-summary` | Stop | heartbeat `online` to gbrain with the turn summary (redacted) as its note |

Stop returns at most once per turn and never while `stop_hook_active` is set, so a hook cannot
loop the agent. The check receipt is written by PostToolUse when a command running `check.sh`
finishes with exit code 0: the HEAD commit of that repo is recorded in
`~/.local/state/tyrande/checks.json`.

gbrain is several MCP servers; each tool in `gbrain.tools` names its `server`. The defaults, checked
against the live servers' `tools/list`:

| Hook | Server | Tool and arguments |
|---|---|---|
| `gbrain-inbox` | `swarm` | `list_my_pending` (no arguments) |
| `gbrain-inbox` | `tasks` | `task_list {assignee: "tyrande"}`, then `agent_heartbeat {agent: "tyrande", status: "online"}` |
| `recall` | `recall` | `recall {query, limit: 5}` |
| `turn-summary` | `tasks` | `agent_heartbeat {agent: "tyrande", status: "online", note: <summary>}` |

`agent_heartbeat` accepts `status` `online` or `busy` and an optional `note`. A server's URL comes
from `gbrain.urls` in the switchboard (defaults: `swarm`, `tasks`, `recall`, `memory` at
`https://mcp.orgrimmar.xyz/{swarm,task,recall,memory}/mcp`); a server missing there is looked up in
the `[mcp_servers.<server>]` entry of `$CODEX_HOME/config.toml`. The key comes from `GBRAIN_BEARER` /
`GBRAIN_API_KEY` or `~/.secrets/gbrain.env` and is the same for every server. It is only sent as
the `Authorization` header and never printed.

Doctor (`bun run doctor`, and the `/doctor` command in the chat) checks the pack when
`KROT_CODEX_HOOKS=1`: hooks registered for every event and trusted by Codex. `/doctor` lists a
missing or untrusted pack as a problem and shows a healthy one as a line under the report.

## The Codex hook contract (verified)

Codex CLI 0.172.0 could not be run inside the job that built this pack, so the contract was read
from the installed binary (`@openai/codex-linux-x64/.../bin/codex`): it embeds the JSON schema of
every hook's input and output (titles `pre-tool-use.command.input`, `stop.command.output`, ...)
and the error messages of its output parser.

- Events: `PreToolUse`, `PermissionRequest`, `PostToolUse`, `PreCompact`, `PostCompact`,
  `SessionStart`, `SessionEnd`, `UserPromptSubmit`, `SubagentStart`, `SubagentStop`, `Stop`, `Interrupt`.
- Input (stdin JSON): common `session_id`, `turn_id`, `cwd`, `model`, `permission_mode`,
  `transcript_path`, `hook_event_name`; PreToolUse/PostToolUse add `tool_name`, `tool_input`,
  `tool_use_id` (+ `tool_response`); UserPromptSubmit `prompt`; SessionStart `source`
  (`startup|resume|clear|compact|fork`); Stop `last_assistant_message`, `stop_hook_active`.
- Output (stdout JSON): `continue`, `stopReason`, `suppressOutput`, `systemMessage` everywhere;
  `hookSpecificOutput.additionalContext` for SessionStart, UserPromptSubmit, PreToolUse, PostToolUse.
- Blocking a tool call: `hookSpecificOutput.permissionDecision: "deny"` + `permissionDecisionReason`.
  `allow` and `ask` are rejected by 0.172.0 ("PreToolUse hook returned unsupported
  permissionDecision:allow"). Exit code 2 with the reason on stderr also blocks.
- Stop / PostToolUse / UserPromptSubmit: `decision: "block"` + `reason`; for Stop the reason is
  the continuation prompt ("Stop hook requested continuation without a prompt; ignoring the block").
- Config: a `hooks.json` with `{"hooks": {"<Event>": [{"matcher"?, "hooks": [{"type": "command", "command": ...}]}]}}`;
  handler types `command`, `mcpTool`, `prompt`.
- Trust: persisted in `config.toml` as `hooks.state."<key>".trusted_hash`; App Server
  `hooks/list` reports `sourcePath`, `eventName`, `currentHash`, `trustStatus` per hook;
  `--dangerously-bypass-hook-trust` skips the check for one invocation ("Intended only for
  automation that already vets hook sources").

Not verified: that Codex reads the user-level file at `$CODEX_HOME/hooks.json` (the binary names
`hooks.json` and the plugin path `hooks/hooks.json`; the location follows the Codex docs as
quoted in the brief; doctor's `hooks/list` check shows whether Codex picked the file up), the exact name of the per-handler timeout field in `hooks.json` (the pack sets
none and keeps its own timeouts short), the `<key>` format and hash algorithm of the trust
record (so the installer does not write it), and the parameters of `hooks/list` (doctor sends
`{}` and reports a warning if Codex rejects it).
