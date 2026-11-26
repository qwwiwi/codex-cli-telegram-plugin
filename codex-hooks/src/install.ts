// Installs the pack into Codex and checks it for doctor.
//   bun codex-hooks/src/install.ts          register the hooks in $CODEX_HOME/hooks.json
// Codex runs a new or changed hook only after its trust is persisted (config.toml
// hooks.state."<key>".trusted_hash, written when the user trusts the hook in Codex). The installer
// does not forge that hash: doctor reports untrusted hooks and how to trust them.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { DEFAULT_CONFIG } from './config.js'
import { record, type HookEvent, type Json } from './types.js'

export const PACK_EVENTS: readonly HookEvent[] = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']
const MARK = '/codex-hooks/src/main.ts'
// Every doctor line about the pack starts with this, so /doctor can show the pack's state.
export const HOOKS_CHECK_PREFIX = 'Хуки Codex'

export interface PackPaths { codexHome: string; configFile: string; bun: string; main: string }
export interface Check { status: 'ok' | 'warning' | 'error'; message: string }
// One hook as Codex lists it (app-server hooks/list): only the fields the doctor reads.
export interface ListedHook { eventName?: unknown; sourcePath?: unknown; trustStatus?: unknown }

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`

function writeAtomic(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, content, { mode: 0o600 })
  renameSync(temp, file)
}

function groups(value: unknown): Json[] {
  return Array.isArray(value) ? value.map(record) : []
}

function isPackGroup(group: Json): boolean {
  return groups(group.hooks).some(hook => typeof hook.command === 'string' && hook.command.includes(MARK))
}

export function installHooks(paths: PackPaths): { hooksFile: string; configWritten: boolean } {
  const hooksFile = join(paths.codexHome, 'hooks.json')
  let file: Json = {}
  if (existsSync(hooksFile)) file = record(JSON.parse(readFileSync(hooksFile, 'utf8')))
  const hooks = { ...record(file.hooks) }
  for (const event of PACK_EVENTS) {
    const kept = groups(hooks[event]).filter(group => !isPackGroup(group))
    kept.push({ hooks: [{ type: 'command', command: `${quote(paths.bun)} ${quote(paths.main)} ${event}` }] })
    hooks[event] = kept
  }
  writeAtomic(hooksFile, JSON.stringify({ ...file, hooks }, null, 2) + '\n')
  const configWritten = !existsSync(paths.configFile)
  if (configWritten) writeAtomic(paths.configFile, JSON.stringify({ enabled: DEFAULT_CONFIG.enabled }, null, 2) + '\n')
  return { hooksFile, configWritten }
}

export async function checkHooksPack(paths: PackPaths, listHooks: () => Promise<ListedHook[]>): Promise<Check[]> {
  const hooksFile = join(paths.codexHome, 'hooks.json')
  let registered: string[] = []
  try {
    const hooks = record(record(JSON.parse(readFileSync(hooksFile, 'utf8'))).hooks)
    registered = PACK_EVENTS.filter(event => groups(hooks[event]).some(group => groups(group.hooks)
      .some(hook => typeof hook.command === 'string' && hook.command.includes(MARK) && hook.command.includes(paths.main))))
  } catch { /* missing or broken: reported below */ }
  if (registered.length !== PACK_EVENTS.length || !existsSync(paths.main)) {
    return [{ status: 'error', message: `${HOOKS_CHECK_PREFIX} не установлены или устарели в ${hooksFile}. Запустите ./install.sh --hooks.` }]
  }
  const present: Check = { status: 'ok', message: `${HOOKS_CHECK_PREFIX} зарегистрированы для ${PACK_EVENTS.length} событий.` }
  let listed: ListedHook[]
  try {
    listed = (await listHooks()).filter(hook => hook.sourcePath === hooksFile)
  } catch {
    return [present, { status: 'warning', message: `${HOOKS_CHECK_PREFIX}: не удалось проверить доверие к ним через Codex App Server. Запустите codex и подтвердите хуки, затем повторите /doctor.` }]
  }
  const trusted = listed.filter(hook => hook.trustStatus === 'trusted')
  if (listed.length >= PACK_EVENTS.length && trusted.length === listed.length) {
    return [present, { status: 'ok', message: `${HOOKS_CHECK_PREFIX}: Codex им доверяет, они выполняются.` }]
  }
  return [present, { status: 'warning', message: `${HOOKS_CHECK_PREFIX}: Codex ещё не доверяет им, поэтому они не выполняются. Откройте codex в терминале под пользователем моста, подтвердите доверие к хукам и повторите /doctor.` }]
}

// Collects every object with a sourcePath from an app-server hooks/list response, whatever its nesting.
export function listedHooks(value: unknown): ListedHook[] {
  if (Array.isArray(value)) return value.flatMap(listedHooks)
  const object = record(value)
  const own = typeof object.sourcePath === 'string' ? [object as ListedHook] : []
  return [...own, ...Object.values(object).filter(item => typeof item === 'object' && item !== null).flatMap(listedHooks)]
}

export function defaultPaths(env: Record<string, string | undefined>): PackPaths {
  const home = env.HOME ?? homedir()
  return {
    codexHome: env.CODEX_HOME ?? join(home, '.codex'),
    configFile: env.CODEX_HOOKS_CONFIG ?? join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'krotov-plugin', 'codex-hooks.json'),
    bun: process.execPath,
    main: join(import.meta.dir, 'main.ts'),
  }
}

if (import.meta.main) {
  const paths = defaultPaths(process.env)
  const result = installHooks(paths)
  console.log(`Хуки Codex записаны в ${result.hooksFile}.`)
  if (result.configWritten) console.log(`Создан файл переключателей хуков ${paths.configFile} (все включены). Хуки gbrain заработают, когда вы впишете туда agent и адреса серверов gbrain.`)
  console.log('Codex выполнит хуки только после подтверждения доверия: откройте codex в терминале и подтвердите хуки.')
}
