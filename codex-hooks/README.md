# Codex hooks pack

Optional hooks for an autonomous Codex agent (approval mode `never`): safety guards in front of
every shell command, a git gate, gbrain memory at session start and on each owner message, and
checks at the end of a turn. Bun scripts, no dependencies beyond the bridge's own checkout.

Install: `./install.sh --hooks` (on by default for a fresh install in mode `never`; `--no-hooks`
skips it), or directly `bun codex-hooks/src/install.ts`. The installer writes the five event
entries into `$CODEX_HOME/hooks.json` (keeping hooks of other tools), creates the switchboard
`~/.config/krotov-plugin/codex-hooks.json` if it is missing and sets `KROT_CODEX_HOOKS=1` in
`plugin/.env`, so `bun run doctor` checks the pack.

**Trust step.** Codex runs a new or changed hook only after its trust is persisted. After
installing, open `codex` in a terminal as the bridge user and trust the hooks; `bun run doctor`
then reports them as trusted. The installer does not write the trust record itself (see below).

## The hooks

Each hook can be switched off in `~/.config/krotov-plugin/codex-hooks.json` (`"enabled": {"recall": false}`).
A broken or missing file means all hooks on. Network hooks have a short timeout (gbrain 3 s,
`gh` 8 s) and fail open with a line in `~/.local/state/krotov-plugin/codex-hooks/hooks.log`. The two guards fail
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
| 7 | `activity-log` | PostToolUse | one JSON line per tool call (tool, cwd, redacted command, exit code; never the output) in `~/.local/state/krotov-plugin/codex-hooks/activity.jsonl`, rotated to `.1` at 5 MB |
| 8 | `hanging-prs` | Stop | own open PRs (`gh search prs --author @me`) older than 2 h: finish or merge; at most once per 2 h |
| 9 | `done-evidence` | Stop | «готово / сделано / done» while the turn ran tools but no test or check command: return for evidence |
| 14b | `dirty-repo` | Stop | a repo touched this turn has uncommitted changes or unpushed commits: commit, push, open a PR |
| 10 | `turn-summary` | Stop | heartbeat `online` to gbrain with the turn summary (redacted) as its note |

Stop returns at most once per turn and never while `stop_hook_active` is set, so a hook cannot
loop the agent. The check receipt is written only when the command is exactly the repo's
`scripts/check.sh` (optionally `bash scripts/check.sh`, after `cd DIR &&`), the exit code 0 is
known, and HEAD and a clean tree (`git status --porcelain` empty) are the same before
(PreToolUse) and after (PostToolUse): the pre-run commit is recorded in
`~/.local/state/krotov-plugin/codex-hooks/checks.json` (0600, outside the repo). A push needs a
receipt for the sha of every pushed source ref; `gh pr merge` needs `--match-head-commit <literal sha>`.

**Deletion needs a backup.** `rm`, `rmdir`, `unlink`, `shred`, `truncate`, `find -delete`,
`git clean -f`, `git branch -D`, `> existing-file`, a local `DROP`/`TRUNCATE`, and
`git reset --hard` / `checkout -- .` / `restore .` on a dirty tree are denied unless every target
is scratch (temp dirs, `~/.cache`, `~/.trash`, `node_modules`, `dist`, `build`, `.next`, `target`,
`__pycache__`, `.venv`, git-ignored paths) or a backup receipt younger than 60 minutes covers it.
Receipts come from a successful `tar c…f ~/backups/…`, `cp -a … ~/backups/…`, `rsync -a … ~/backups/…`,
`mv … ~/.trash/…`, `pg_dump`/`mysqldump` into `~/backups/` (`db:<name>`), `git stash` or
`git branch backup/…` (the repository). `bun codex-hooks/src/install.ts --uninstall` removes exactly
the pack's handlers and `KROT_CODEX_HOOKS` from `plugin/.env`.

### gbrain

The three gbrain hooks (`gbrain-inbox`, `recall`, `turn-summary`) and the gbrain part of
`session-sanity` need two things the pack does not ship: your agent id and the address of your
gbrain MCP servers. Without either, they skip and write one line to `hooks.log`
(`gbrain hooks skipped: ...`); every other hook works as usual.

- **Agent id:** `"agent"` in the switchboard, or the env variable `CODEX_HOOKS_AGENT_ID` (env wins).
- **Server addresses:** gbrain is several MCP servers; each tool in `gbrain.tools` names its
  `server` (defaults `swarm`, `tasks`, `recall`). A server's URL is taken, in this order, from the
  env variable `CODEX_HOOKS_GBRAIN_URL_<SERVER>` (the name upper-cased, other characters as `_`),
  from `gbrain.urls` in the switchboard, or from the `url` of the `[mcp_servers.<server>]` entry in
  `$CODEX_HOME/config.toml`. So if Codex already knows your gbrain servers under these names,
  nothing else is needed.
- **Key:** `GBRAIN_BEARER` / `GBRAIN_API_KEY` from the environment, else read from the file named by
  `gbrain.envFile` (default `~/.secrets/gbrain.env`, a `GBRAIN_BEARER=...` line). The same key goes
  to every server, only as the `Authorization` header; it is never printed or logged.

A switchboard with gbrain set up (example addresses):

```json
{
  "agent": "my-agent",
  "gbrain": {
    "urls": {
      "swarm": "https://gbrain.example.com/swarm/mcp",
      "tasks": "https://gbrain.example.com/task/mcp",
      "recall": "https://gbrain.example.com/recall/mcp"
    },
    "envFile": "~/.secrets/gbrain.env"
  }
}
```

The tools and arguments the hooks call by default (`<agent>` is the configured agent id):

| Hook | Server | Tool and arguments |
|---|---|---|
| `gbrain-inbox` | `swarm` | `list_my_pending` (no arguments) |
| `gbrain-inbox` | `tasks` | `task_list {assignee: <agent>}`, then `agent_heartbeat {agent: <agent>, status: "online"}` |
| `recall` | `recall` | `recall {query, limit: 5}` |
| `turn-summary` | `tasks` | `agent_heartbeat {agent: <agent>, status: "online", note: <summary>}` |

`agent_heartbeat` accepts `status` `online` or `busy` and an optional `note`. A tool's `server`,
`name` and `arguments` can be changed in `gbrain.tools` of the switchboard.

Other env overrides: `CODEX_HOOKS_CONFIG` (path of the switchboard) and `CODEX_HOOKS_STATE_DIR`
(state directory, default `~/.local/state/krotov-plugin/codex-hooks`).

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
