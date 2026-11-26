// Installs the pack into Codex, removes it, and checks it for doctor.
//   bun codex-hooks/src/install.ts               register the hooks in $CODEX_HOME/hooks.json
//   bun codex-hooks/src/install.ts --uninstall   remove exactly our handlers and KROT_CODEX_HOOKS from plugin/.env
// Codex runs a new or changed hook only after its trust is persisted (config.toml
// hooks.state."<key>".trusted_hash, written when the user trusts the hook in Codex). The installer
// does not forge that hash: doctor reports untrusted hooks and how to trust them.
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync, type Stats } from 'node:fs'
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

// Our handler is exactly `'<bun>' '<...>/codex-hooks/src/main.ts' <Event>`: a sibling that merely
// mentions the pack path (an audit log line, a wrapper) is not ours.
const OURS = new RegExp(`^'[^']*' '[^']*${MARK.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}' (?:${PACK_EVENTS.join('|')})$`)
const isOurs = (hook: Json) => typeof hook.command === 'string' && OURS.test(hook.command)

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

// hooks.json.bak.<time>, or .bak.<time>.<n> when that name is taken (two runs in one second).
function backupName(file: string, now: Date): string {
  const base = `${file}.bak.${stamp(now)}`
  let name = base
  for (let n = 1; existsSync(name); n++) name = `${base}.${n}`
  return name
}

// Writes hooks.json only when it changes, after copying the previous file to hooks.json.bak.<time>.
function writeHooks(hooksFile: string, file: Json, hooks: Json, now: Date): void {
  const next = JSON.stringify({ ...file, hooks }, null, 2) + '\n'
  if (existsSync(hooksFile)) {
    if (readFileSync(hooksFile, 'utf8') === next) return
    copyFileSync(hooksFile, backupName(hooksFile, now))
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

// Managed hooks: a root-owned copy of the pack registered in /etc/codex/requirements.toml. Codex
// runs system-layer hooks without a trust step and the agent cannot edit or switch them off;
// onFailure = "block" makes a PreToolUse crash or timeout a deny instead of a pass.
export const MANAGED_MARK = '# krotov-plugin codex-hooks: managed hooks'
export const ETC_CODEX = '/etc/codex'
const BUNDLE = 'codex-hooks.js'
const HOOK_TIMEOUT_S = 30

const tomlString = (value: string) => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`

export function managedToml(bun: string, managedDir: string): string {
  const lines = [MANAGED_MARK, '', '[hooks]', `managed_dir = ${tomlString(managedDir)}`]
  for (const event of PACK_EVENTS) {
    lines.push('', `[[hooks.${event}]]`, `[[hooks.${event}.hooks]]`, 'type = "command"',
      `command = ${tomlString(`${quote(bun)} ${quote(`${managedDir}/${BUNDLE}`)} ${event}`)}`, `timeout = ${HOOK_TIMEOUT_S}`)
    if (event === 'PreToolUse') lines.push('onFailure = "block"')
  }
  return lines.join('\n') + '\n'
}

// Writes requirements.toml and the one-file bundle of the pack to `staging` and returns the one
// line the owner runs to install them. Never runs sudo itself.
export async function stageManaged(paths: PackPaths, staging: string, etc = ETC_CODEX): Promise<{ command: string; existing: boolean }> {
  mkdirSync(staging, { recursive: true, mode: 0o700 })
  const managedDir = `${etc}/hooks`
  const built = await Bun.build({ entrypoints: [paths.main], target: 'bun', outdir: staging, naming: BUNDLE })
  if (!built.success) throw new Error(`could not bundle the hooks pack: ${built.logs.map(log => String(log)).join('; ')}`)
  writeAtomic(join(staging, 'requirements.toml'), managedToml(paths.bun, managedDir))
  const command = `sudo install -D -o root -g root -m 0644 ${quote(join(staging, 'requirements.toml'))} ${quote(`${etc}/requirements.toml`)}`
    + ` && sudo install -D -o root -g root -m 0644 ${quote(join(staging, BUNDLE))} ${quote(`${managedDir}/${BUNDLE}`)}`
  return { command, existing: existsSync(`${etc}/requirements.toml`) }
}

const rootOwned = (stat: Stats) => stat.uid === 0 && (stat.mode & 0o022) === 0

// The managed guards are active when requirements.toml carries our hooks with onFailure = "block"
// and both files are owned by root and not writable by anyone else.
export function guardsActive(etc = ETC_CODEX, owned: (stat: Stats) => boolean = rootOwned): { active: boolean; why: string } {
  const toml = `${etc}/requirements.toml`
  const bundle = `${etc}/hooks/${BUNDLE}`
  let content: string
  try { content = readFileSync(toml, 'utf8') } catch { return { active: false, why: `нет ${toml}` } }
  if (!content.includes(MANAGED_MARK) || !/\[\[hooks\.PreToolUse\.hooks\]\][^[]*onFailure = "block"/.test(content)) {
    return { active: false, why: `${toml} не содержит управляемых хуков пакета с onFailure = "block"` }
  }
  for (const file of [toml, bundle]) {
    let stat: Stats
    try { stat = statSync(file) } catch { return { active: false, why: `нет ${file}` } }
    if (!owned(stat)) return { active: false, why: `${file} принадлежит не root или доступен на запись не только root` }
  }
  return { active: true, why: 'ok' }
}

const SANDBOX_FLAG = /^[ \t]*(?:export[ \t]+)?KROT_CODEX_SANDBOX[ \t]*=.*(?:\n|$)/gm

// Full access only behind active guards: writes KROT_CODEX_SANDBOX=danger-full-access to the bridge
// env file when `guards` is active, otherwise leaves the file as it is. True when written.
export function activateFullAccess(envFile: string, guards: { active: boolean }): boolean {
  if (!guards.active) return false
  const content = existsSync(envFile) ? readFileSync(envFile, 'utf8') : ''
  const kept = content.replace(SANDBOX_FLAG, '')
  writeAtomic(envFile, `${kept}${kept && !kept.endsWith('\n') ? '\n' : ''}KROT_CODEX_SANDBOX=danger-full-access\n`)
  return true
}

export function managedCheck(etc = ETC_CODEX): Check {
  const guards = guardsActive(etc)
  return guards.active
    ? { status: 'ok', message: `${HOOKS_CHECK_PREFIX}: защита установлена как управляемые хуки в ${etc} (onFailure = block).` }
    : { status: 'warning', message: `${HOOKS_CHECK_PREFIX}: управляемые хуки не активны (${guards.why}). Запустите ./install.sh --hooks и выполните строку sudo install, которую он напечатает.` }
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
  const flag = (name: string) => { const index = process.argv.indexOf(name); return index >= 0 ? process.argv[index + 1] : undefined }
  const envFile = flag('--env-file') ?? join(import.meta.dir, '..', '..', 'plugin', '.env')
  if (process.argv.includes('--uninstall')) {
    const result = uninstallHooks(paths, envFile)
    console.log(`Хуки Codex удалены из ${result.hooksFile}; остальные хуки на месте.`)
    if (result.envChanged) console.log(`KROT_CODEX_HOOKS убран из ${envFile}. Перезапустите мост, чтобы /doctor перестал проверять хуки.`)
    if (existsSync(`${ETC_CODEX}/requirements.toml`)) console.log(`Управляемые хуки в ${ETC_CODEX} удаляет владелец: sudo rm ${ETC_CODEX}/hooks/${BUNDLE} и наш блок в ${ETC_CODEX}/requirements.toml.`)
  } else {
    const guards = guardsActive()
    if (guards.active) {
      // The managed copy runs: a user-level copy would run every hook twice.
      uninstallHooks(paths, undefined)
      console.log(`Защита работает как управляемые хуки в ${ETC_CODEX}; пользовательские хуки пакета убраны из hooks.json.`)
    } else {
      const result = installHooks(paths)
      console.log(`Хуки Codex записаны в ${result.hooksFile}.`)
      if (result.configWritten) console.log(`Создан файл переключателей хуков ${paths.configFile} (все включены). Хуки gbrain заработают, когда вы впишете туда agent и адреса серверов gbrain.`)
      const staged = await stageManaged(paths, join(paths.codexHome, 'managed-hooks'))
      console.log('Чтобы агент не мог отключить защиту, установите её от root одной командой:')
      console.log(staged.command)
      if (staged.existing) console.log(`Внимание: ${ETC_CODEX}/requirements.toml уже есть, команда его заменит. Если там ваши настройки, перенесите их в новый файл.`)
      console.log('Потом снова запустите ./install.sh --hooks: полный доступ агенту включится только после этого.')
    }
    if (process.argv.includes('--full-access')) {
      console.log(activateFullAccess(envFile, guards)
        ? `Полный доступ (KROT_CODEX_SANDBOX=danger-full-access) записан в ${envFile}: защита активна.`
        : `Полный доступ не включён: ${guards.why}. Агент работает в песочнице, пока защита не установлена.`)
    }
  }
}
