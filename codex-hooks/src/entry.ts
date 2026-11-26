// Everything main.ts does except owning the process runner: resolve paths and config, build the
// gbrain client, parse stdin, dispatch, render. Separate so tests can drive it with a fake runner.
import { appendFileSync, mkdirSync, readFileSync, statSync, truncateSync } from 'node:fs'
import { join } from 'node:path'
import { loadConfig, type HooksConfig } from './config.js'
import { dispatch } from './dispatch.js'
import { createGbrain, mcpUrlFromToml, tokenFromEnvFile } from './mcp.js'
import { record, type Gbrain, type HookContext, type HookEvent, type McpClient, type Runner } from './types.js'

export const EVENTS: readonly HookEvent[] = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']

function readText(path: string): string | undefined {
  try { return readFileSync(path, 'utf8') } catch { return }
}

// One MCP client per gbrain server, made on first use. The URL comes from the switchboard
// (gbrain.urls), else from the [mcp_servers.<server>] entry of config.toml; every server gets the
// same key.
function gbrainFrom(env: Record<string, string | undefined>, home: string, codexHome: string,
  gbrain: HooksConfig['gbrain']): Gbrain {
  const token = env.GBRAIN_BEARER ?? env.GBRAIN_API_KEY ?? tokenFromEnvFile(readText(join(home, '.secrets', 'gbrain.env')) ?? '')
  let toml: string | undefined
  const clients = new Map<string, McpClient>()
  const client = (server: string): McpClient => {
    const known = clients.get(server)
    if (known) return known
    toml ??= readText(join(codexHome, 'config.toml')) ?? ''
    const url = Object.hasOwn(gbrain.urls, server) ? gbrain.urls[server] : mcpUrlFromToml(toml, server)
    if (!url) throw new Error(`gbrain server ${server} has no URL`)
    const made = createGbrain(url, token, gbrain.timeoutMs)
    clients.set(server, made)
    return made
  }
  return {
    call: async (server, tool, args) => client(server).call(tool, args),
    ping: async server => client(server).ping(),
  }
}

export async function runHook(eventName: string | undefined, stdin: string,
  env: Record<string, string | undefined>, home: string, run: Runner): Promise<string> {
  const stateDir = env.TYRANDE_STATE_DIR ?? join(env.XDG_STATE_HOME ?? join(home, '.local', 'state'), 'tyrande')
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
  const configFile = env.TYRANDE_HOOKS_CONFIG ?? join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'tyrande', 'codex-hooks.json')
  const config = loadConfig(configFile, log)
  const codexHome = env.CODEX_HOME ?? join(home, '.codex')
  const ctx: HookContext = {
    event, input, config, home, codexHome, stateDir, run, log,
    now: () => Date.now(),
    gbrain: gbrainFrom(env, home, codexHome, config.gbrain),
  }
  return JSON.stringify(await dispatch(ctx))
}
