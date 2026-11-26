// The pack's switchboard: one JSON file (default ~/.config/tyrande/codex-hooks.json, override with
// TYRANDE_HOOKS_CONFIG) turns each hook on or off, names the gbrain tools and the MCP server each one
// lives on, and maps those servers to URLs. A missing or broken file means the defaults: every hook on.
import { readFileSync } from 'node:fs'
import { record, type Json } from './types.js'

export const HOOK_IDS = [
  'gbrain-inbox', // 1  SessionStart: inbox + own tasks + heartbeat online
  'recall', // 2  UserPromptSubmit: gbrain recall on the owner message
  'correction', // 3  UserPromptSubmit: correction phrase -> record the lesson in learning/
  'safety', // 4  PreToolUse: destructive commands and secret files (fails closed)
  'git-gate', // 5  PreToolUse: push to main, check.sh receipt, --match-head-commit (fails closed)
  'secret-warning', // 6  PostToolUse: token-shaped secret in tool output
  'activity-log', // 7  PostToolUse: one JSON line per tool call, rotated
  'hanging-prs', // 8  Stop: own open PRs older than prAgeHours
  'done-evidence', // 9  Stop: "готово" without a test or check this turn
  'turn-summary', // 10 Stop: turn summary + heartbeat to gbrain
  'active-briefs', // 11 SessionStart + first prompt: brief/CHECKLIST.md progress
  'subagent-nudge', // 12 UserPromptSubmit: multi-part ask -> subagents
  'session-sanity', // 13 SessionStart: model, approval, multi_agent, gbrain, AGENTS.md
  'main-branch-edit', // 14a PreToolUse: editing while on main
  'dirty-repo', // 14b Stop: uncommitted or unpushed work in a touched repo
] as const

export type HookId = typeof HOOK_IDS[number]

// One gbrain tool call: the MCP server it lives on (a key of gbrain.urls, or an [mcp_servers.<server>]
// entry of $CODEX_HOME/config.toml), the tool name and its fixed arguments.
export interface ToolSpec { server: string; name: string; arguments: Json }

export interface HooksConfig {
  enabled: Record<HookId, boolean>
  agent: string
  gbrain: {
    // MCP endpoint of each gbrain server. A server missing here is looked up in config.toml.
    urls: Record<string, string>
    timeoutMs: number
    tools: { inbox: ToolSpec; tasks: ToolSpec; heartbeat: ToolSpec; recall: ToolSpec; turnSummary: ToolSpec }
  }
  briefRoots: string[]
  prAgeHours: number
  activityMaxBytes: number
}

// gbrain servers, tool names and arguments as the live gbrain MCP servers expose them (checked
// against their tools/list). agent_heartbeat takes status "online" or "busy" and an optional note;
// the turn-summary hook puts the summary into the note.
export const DEFAULT_CONFIG: HooksConfig = {
  enabled: Object.fromEntries(HOOK_IDS.map(id => [id, true])) as Record<HookId, boolean>,
  agent: 'tyrande',
  gbrain: {
    urls: {
      swarm: 'https://mcp.orgrimmar.xyz/swarm/mcp',
      tasks: 'https://mcp.orgrimmar.xyz/task/mcp',
      recall: 'https://mcp.orgrimmar.xyz/recall/mcp',
      memory: 'https://mcp.orgrimmar.xyz/memory/mcp',
    },
    timeoutMs: 3000,
    tools: {
      inbox: { server: 'swarm', name: 'list_my_pending', arguments: {} },
      tasks: { server: 'tasks', name: 'task_list', arguments: { assignee: 'tyrande' } },
      heartbeat: { server: 'tasks', name: 'agent_heartbeat', arguments: { agent: 'tyrande', status: 'online' } },
      recall: { server: 'recall', name: 'recall', arguments: { limit: 5 } },
      turnSummary: { server: 'tasks', name: 'agent_heartbeat', arguments: { agent: 'tyrande', status: 'online' } },
    },
  },
  briefRoots: ['~/workspace', '~/projects'],
  prAgeHours: 2,
  activityMaxBytes: 5_000_000,
}

function toolSpec(value: unknown, fallback: ToolSpec): ToolSpec {
  const spec = record(value)
  return {
    server: typeof spec.server === 'string' && spec.server ? spec.server : fallback.server,
    name: typeof spec.name === 'string' && spec.name ? spec.name : fallback.name,
    arguments: spec.arguments === undefined ? fallback.arguments : record(spec.arguments),
  }
}

export function loadConfig(path: string, log: (message: string) => void = () => undefined): HooksConfig {
  let file: Json
  try {
    file = record(JSON.parse(readFileSync(path, 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log(`config ${path} unreadable, using defaults`)
    return DEFAULT_CONFIG
  }
  const enabled = { ...DEFAULT_CONFIG.enabled }
  for (const [id, on] of Object.entries(record(file.enabled))) {
    if ((HOOK_IDS as readonly string[]).includes(id) && typeof on === 'boolean') enabled[id as HookId] = on
  }
  const gbrain = record(file.gbrain)
  const tools = record(gbrain.tools)
  const base = DEFAULT_CONFIG.gbrain.tools
  const number = (value: unknown, fallback: number) => typeof value === 'number' && value > 0 ? value : fallback
  const urls = { ...DEFAULT_CONFIG.gbrain.urls }
  for (const [server, url] of Object.entries(record(gbrain.urls))) {
    if (typeof url === 'string' && /^https?:\/\//.test(url)) urls[server] = url
  }
  return {
    enabled,
    agent: typeof file.agent === 'string' && file.agent ? file.agent : DEFAULT_CONFIG.agent,
    gbrain: {
      urls,
      timeoutMs: number(gbrain.timeoutMs, DEFAULT_CONFIG.gbrain.timeoutMs),
      tools: {
        inbox: toolSpec(tools.inbox, base.inbox),
        tasks: toolSpec(tools.tasks, base.tasks),
        heartbeat: toolSpec(tools.heartbeat, base.heartbeat),
        recall: toolSpec(tools.recall, base.recall),
        turnSummary: toolSpec(tools.turnSummary, base.turnSummary),
      },
    },
    briefRoots: Array.isArray(file.briefRoots) && file.briefRoots.every(root => typeof root === 'string')
      ? file.briefRoots as string[] : DEFAULT_CONFIG.briefRoots,
    prAgeHours: number(file.prAgeHours, DEFAULT_CONFIG.prAgeHours),
    activityMaxBytes: number(file.activityMaxBytes, DEFAULT_CONFIG.activityMaxBytes),
  }
}
