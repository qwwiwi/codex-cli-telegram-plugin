// Everything main.ts does except owning the process runner: resolve paths and config, build the
// gbrain client, parse stdin, dispatch, render. Separate so tests can drive it with a fake runner.
import { appendFileSync, mkdirSync, readFileSync, statSync, truncateSync } from 'node:fs'
import { join } from 'node:path'
import { loadConfig } from './config.js'
import { dispatch } from './dispatch.js'
import { createGbrain, mcpUrlFromToml, tokenFromEnvFile } from './mcp.js'
import { record, type Gbrain, type HookContext, type HookEvent, type Runner } from './types.js'

export const EVENTS: readonly HookEvent[] = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']

function readText(path: string): string | undefined {
  try { return readFileSync(path, 'utf8') } catch { return }
}

function gbrainFrom(env: Record<string, string | undefined>, home: string, codexHome: string,
  server: string, timeoutMs: number): Gbrain | undefined {
  const url = env.GBRAIN_MCP_URL ?? mcpUrlFromToml(readText(join(codexHome, 'config.toml')) ?? '', server)
  if (!url) return
  const token = env.GBRAIN_BEARER ?? env.GBRAIN_API_KEY ?? tokenFromEnvFile(readText(join(home, '.secrets', 'gbrain.env')) ?? '')
  return createGbrain(url, token, timeoutMs)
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
    gbrain: gbrainFrom(env, home, codexHome, config.gbrain.server, config.gbrain.timeoutMs),
  }
  return JSON.stringify(await dispatch(ctx))
}
