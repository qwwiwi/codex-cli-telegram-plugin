// Installs the pack into Codex, removes it, and checks it for doctor.
//   bun codex-hooks/src/install.ts               register the hooks in $CODEX_HOME/hooks.json
//   bun codex-hooks/src/install.ts --uninstall   remove exactly our handlers and KROT_CODEX_HOOKS from plugin/.env
// Codex runs a new or changed hook only after its trust is persisted (config.toml
// hooks.state."<key>".trusted_hash, written when the user trusts the hook in Codex). The installer
// does not forge that hash: doctor reports untrusted hooks and how to trust them.
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { DEFAULT_CONFIG } from './config.js'
import { record, type HookEvent, type Json, type Runner } from './types.js'

export const PACK_EVENTS: readonly HookEvent[] = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']
const MARK = '/codex-hooks/src/main.ts'
// Every doctor line about the pack starts with this, so /doctor can show the pack's state.
export const HOOKS_CHECK_PREFIX = 'Хуки Codex'
const ENV_FLAG = /^[ \t]*(?:export[ \t]+)?KROT_CODEX_HOOKS[ \t]*=.*(?:\n|$)/gm

export interface PackPaths { codexHome: string; configFile: string; bun: string; main: string }
export interface Check { status: 'ok' | 'warning' | 'error'; message: string }
// One hook as Codex lists it (app-server hooks/list): only the fields the doctor reads. `command`
// is used when the listing carries it; otherwise our handler is found by its position in the event.
export interface ListedHook { eventName?: unknown; sourcePath?: unknown; trustStatus?: unknown; command?: unknown }

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`
export const packCommand = (paths: PackPaths, event: HookEvent) => `${quote(paths.bun)} ${quote(paths.main)} ${event}`

function writeAtomic(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, content, { mode: 0o600 })
  renameSync(temp, file)
}

function groups(value: unknown): Json[] {
  return Array.isArray(value) ? value.map(record) : []
}

const isOurs = (hook: Json) => typeof hook.command === 'string' && hook.command.includes(MARK)

// The event's groups without our handlers; a group left with no handler is dropped, a mixed group
// keeps its other handlers (and its matcher).
function withoutOurs(value: unknown): Json[] {
  return groups(value).flatMap(group => {
    const handlers = groups(group.hooks)
    if (!handlers.some(isOurs)) return [group]
    const kept = handlers.filter(hook => !isOurs(hook))
    return kept.length ? [{ ...group, hooks: kept }] : []
  })
}

const stamp = (now: Date) => now.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')

// Writes hooks.json only when it changes, after copying the previous file to hooks.json.bak.<time>.
function writeHooks(hooksFile: string, file: Json, hooks: Json, now: Date): void {
  const next = JSON.stringify({ ...file, hooks }, null, 2) + '\n'
  if (existsSync(hooksFile)) {
    if (readFileSync(hooksFile, 'utf8') === next) return
    copyFileSync(hooksFile, `${hooksFile}.bak.${stamp(now)}`)
  }
  writeAtomic(hooksFile, next)
}

function readHooksFile(hooksFile: string): Json {
  return existsSync(hooksFile) ? record(JSON.parse(readFileSync(hooksFile, 'utf8'))) : {}
}

export function installHooks(paths: PackPaths, now = new Date()): { hooksFile: string; configWritten: boolean } {
  const hooksFile = join(paths.codexHome, 'hooks.json')
  const file = readHooksFile(hooksFile)
  const hooks = { ...record(file.hooks) }
  for (const event of PACK_EVENTS) {
    hooks[event] = [...withoutOurs(hooks[event]), { hooks: [{ type: 'command', command: packCommand(paths, event) }] }]
  }
  writeHooks(hooksFile, file, hooks, now)
  const configWritten = !existsSync(paths.configFile)
  if (configWritten) writeAtomic(paths.configFile, JSON.stringify({ enabled: DEFAULT_CONFIG.enabled }, null, 2) + '\n')
  return { hooksFile, configWritten }
}

// Removes our handlers from every event (other handlers stay) and the KROT_CODEX_HOOKS line from
// the bridge env file. The switchboard file stays: it holds the owner's choices.
export function uninstallHooks(paths: PackPaths, envFile: string | undefined, now = new Date()): { hooksFile: string; envChanged: boolean } {
  const hooksFile = join(paths.codexHome, 'hooks.json')
  if (existsSync(hooksFile)) {
    const file = readHooksFile(hooksFile)
    const hooks: Json = {}
    for (const [event, value] of Object.entries(record(file.hooks))) {
      const kept = withoutOurs(value)
      if (kept.length || !PACK_EVENTS.includes(event as HookEvent)) hooks[event] = kept
    }
    writeHooks(hooksFile, file, hooks, now)
  }
  let envChanged = false
  if (envFile && existsSync(envFile)) {
    const content = readFileSync(envFile, 'utf8')
    const next = content.replace(ENV_FLAG, '')
    if (next !== content) { writeAtomic(envFile, next); envChanged = true }
  }
  return { hooksFile, envChanged }
}

const eventKey = (value: unknown) => typeof value === 'string' ? value.toLowerCase().replace(/[^a-z]/g, '') : ''

// For each event, whether Codex trusts OUR handler. Our handler is the listed hook with our exact
// command; without commands in the listing, the one at our handler's position among the event's
// handlers in hooks.json (Codex lists a file's handlers in file order).
function ourTrust(listed: ListedHook[], hooks: Json, paths: PackPaths): boolean {
  return PACK_EVENTS.every(event => {
    const forEvent = listed.filter(hook => eventKey(hook.eventName) === eventKey(event))
    const command = packCommand(paths, event)
    if (forEvent.some(hook => typeof hook.command === 'string')) {
      return forEvent.some(hook => hook.command === command && hook.trustStatus === 'trusted')
    }
    const handlers = groups(hooks[event]).flatMap(group => groups(group.hooks))
    const position = handlers.findIndex(hook => hook.command === command)
    return position >= 0 && forEvent.length === handlers.length && forEvent[position]?.trustStatus === 'trusted'
  })
}

export async function checkHooksPack(paths: PackPaths, listHooks: () => Promise<ListedHook[]>): Promise<Check[]> {
  const hooksFile = join(paths.codexHome, 'hooks.json')
  let registered: string[] = []
  let hooks: Json = {}
  try {
    hooks = record(record(JSON.parse(readFileSync(hooksFile, 'utf8'))).hooks)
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
  if (ourTrust(listed, hooks, paths)) {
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

// Whether a ruleset protects main of the GitHub repository at `dir`: GitHub's rules for the branch
// must include a pull-request rule (direct pushes and unchecked merges are then refused by GitHub).
// undefined outside a git repository.
export function rulesetCheck(run: Runner, dir: string): Check | undefined {
  const top = run(['git', '-C', dir, 'rev-parse', '--show-toplevel'], { timeoutMs: 3000 })
  if (top.code !== 0) return
  const repo = top.stdout.trim()
  const answer = run(['gh', 'api', 'repos/{owner}/{repo}/rules/branches/main'], { cwd: repo, timeoutMs: 8000 })
  let rules: unknown
  try { rules = answer.code === 0 ? JSON.parse(answer.stdout) : undefined } catch { rules = undefined }
  if (!Array.isArray(rules)) {
    return { status: 'warning', message: `${HOOKS_CHECK_PREFIX}: не удалось проверить ruleset на main в ${repo} (gh api). Проверьте, что ruleset требует PR и статус codex-hooks/check.` }
  }
  if (rules.some(rule => record(rule).type === 'pull_request')) {
    return { status: 'ok', message: `${HOOKS_CHECK_PREFIX}: main в ${repo} защищён ruleset.` }
  }
  return { status: 'warning', message: `${HOOKS_CHECK_PREFIX}: на main в ${repo} нет ruleset. Включите в GitHub ruleset: обязательный PR, запрет force push и удаления, обязательный статус codex-hooks/check, пустой список обхода.` }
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
  if (process.argv.includes('--uninstall')) {
    const envFile = join(import.meta.dir, '..', '..', 'plugin', '.env')
    const result = uninstallHooks(paths, envFile)
    console.log(`Хуки Codex удалены из ${result.hooksFile}; остальные хуки на месте.`)
    if (result.envChanged) console.log(`KROT_CODEX_HOOKS убран из ${envFile}. Перезапустите мост, чтобы /doctor перестал проверять хуки.`)
  } else {
    const result = installHooks(paths)
    console.log(`Хуки Codex записаны в ${result.hooksFile}.`)
    if (result.configWritten) console.log(`Создан файл переключателей хуков ${paths.configFile} (все включены). Хуки gbrain заработают, когда вы впишете туда agent и адреса серверов gbrain.`)
    console.log('Codex выполнит хуки только после подтверждения доверия: откройте codex в терминале и подтвердите хуки.')
  }
}
