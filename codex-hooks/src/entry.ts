// Everything main.ts does except owning the process runner: resolve paths and config, build the
// gbrain client, parse stdin, dispatch, render. Separate so tests can drive it with a fake runner.
import { appendFileSync, mkdirSync, readFileSync, statSync, truncateSync } from 'node:fs'
import { join } from 'node:path'
import { AGENT_ENV, loadConfig, URL_ENV_PREFIX, type HooksConfig } from './config.js'
import { dispatch } from './dispatch.js'
import { createGbrain, mcpUrlFromToml, tokenFromEnvFile } from './mcp.js'
import { record, type Gbrain, type HookContext, type HookEvent, type McpClient, type Runner } from './types.js'

export const EVENTS: readonly HookEvent[] = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']

function readText(path: string): string | undefined {
  try { return readFileSync(path, 'utf8') } catch { return }
}

const expandHome = (path: string, home: string) => path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path

// One MCP client per gbrain server, made on first use. The URL comes from the switchboard or env
// (gbrain.urls), else from the [mcp_servers.<server>] entry of config.toml; every server gets the
// same key. gbrain is off (with the reason) without an agent id or without any server URL.
function gbrainFrom(env: Record<string, string | undefined>, home: string, codexHome: string,
  config: HooksConfig, configFile: string): { gbrain: Gbrain } | { off: string } {
  const gbrain = config.gbrain
  if (!config.agent) return { off: `no agent id (set "agent" in ${configFile} or ${AGENT_ENV})` }
  const toml = readText(join(codexHome, 'config.toml')) ?? ''
  const urlOf = (server: string) => Object.hasOwn(gbrain.urls, server) ? gbrain.urls[server] : mcpUrlFromToml(toml, server)
  const servers = [...new Set(Object.values(gbrain.tools).map(spec => spec.server))]
  if (!servers.some(urlOf)) {
    return { off: `no gbrain server URL for ${servers.join(', ')} (set gbrain.urls in ${configFile}, ${URL_ENV_PREFIX}<SERVER> or [mcp_servers.<server>] url in ${join(codexHome, 'config.toml')})` }
  }
  const token = env.GBRAIN_BEARER ?? env.GBRAIN_API_KEY ?? tokenFromEnvFile(readText(expandHome(gbrain.envFile, home)) ?? '')
  const clients = new Map<string, McpClient>()
  const client = (server: string): McpClient => {
    const known = clients.get(server)
    if (known) return known
    const url = urlOf(server)
    if (!url) throw new Error(`gbrain server ${server} has no URL`)
    const made = createGbrain(url, token, gbrain.timeoutMs)
    clients.set(server, made)
    return made
  }
  return {
    gbrain: {
      call: async (server, tool, args) => client(server).call(tool, args),
      ping: async server => client(server).ping(),
    },
  }
}

export async function runHook(eventName: string | undefined, stdin: string,
  env: Record<string, string | undefined>, home: string, run: Runner): Promise<string> {
  const stateDir = env.CODEX_HOOKS_STATE_DIR ?? join(env.XDG_STATE_HOME ?? join(home, '.local', 'state'), 'krotov-plugin', 'codex-hooks')
  const logFile = join(stateDir, 'hooks.log')
  const log = (message: string) => {
    try {
      mkdirSync(stateDir, { recursive: true, mode: 0o700 })
      try { if (statSync(logFile).size > 1_000_000) truncateSync(logFile, 0) } catch { /* new log */ }
      appendFileSync(logFile, `${new Date().toISOString()} ${message}\n`, { mode: 0o600 })
    } catch { /* logging must never break a hook */ }
  }
  const event = EVENTS.find(name => name === eventName)
  if (!event) {
    log(`unknown event ${eventName ?? '(none)'}`)
    return '{}'
  }
  let input
  try {
    input = record(JSON.parse(stdin))
  } catch {
    log(`${event}: unreadable hook input`)
    return event === 'PreToolUse'
      ? JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
        permissionDecisionReason: 'Заблокировано: хук не смог прочитать вызов инструмента.' } })
      : '{}'
  }
  const configFile = env.CODEX_HOOKS_CONFIG ?? join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'krotov-plugin', 'codex-hooks.json')
  const config = loadConfig(configFile, log, env)
  const codexHome = env.CODEX_HOME ?? join(home, '.codex')
  const brain = gbrainFrom(env, home, codexHome, config, configFile)
  const ctx: HookContext = {
    event, input, config, home, codexHome, stateDir, run, log,
    now: () => Date.now(),
    ...('gbrain' in brain ? { gbrain: brain.gbrain } : { gbrain: undefined, gbrainOff: brain.off }),
  }
  return JSON.stringify(await dispatch(ctx))
}
