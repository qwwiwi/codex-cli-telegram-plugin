// Installs the pack into Codex, removes it, and checks it for doctor.
//   bun codex-hooks/src/install.ts               register the hooks in $CODEX_HOME/hooks.json
//   bun codex-hooks/src/install.ts --uninstall   remove exactly our handlers, KROT_CODEX_HOOKS and full access from plugin/.env
// Codex runs a new or changed hook only after its trust is persisted (config.toml
// hooks.state."<key>".trusted_hash, written when the user trusts the hook in Codex). The installer
// does not forge that hash: doctor reports untrusted hooks and how to trust them.
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { DEFAULT_CONFIG } from './config.js'
import { invokingHome } from './home.js'
import { BRIDGE_UID_FILE, bridgeUidContent, MANAGED_DIR_ENV, readBridgeUid, rootOnly, rootOwned, type OwnerTrust } from './scope.js'
import { record, type HookEvent, type Json, type Runner } from './types.js'

export const PACK_EVENTS: readonly HookEvent[] = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']
const MARK = '/codex-hooks/src/main.ts'
// Every doctor line about the pack starts with this, so /doctor can show the pack's state.
export const HOOKS_CHECK_PREFIX = 'Хуки Codex'
const ENV_FLAG = /^[ \t]*(?:export[ \t]+)?KROT_CODEX_HOOKS[ \t]*=.*(?:\n|$)/gm

export interface PackPaths { codexHome: string; configFile: string; bun: string; main: string }
export interface Check { status: 'ok' | 'warning' | 'error'; message: string; blocking?: false }
// One hook as Codex lists it (app-server hooks/list): only the fields the doctor reads. `command`
// is used when the listing carries it; otherwise our handler is found by its position in the event.
// The managed-hook gate (managedListing) also reads handlerType, isManaged and source.
export interface ListedHook {
  eventName?: unknown; sourcePath?: unknown; trustStatus?: unknown; command?: unknown; enabled?: unknown
  handlerType?: unknown; isManaged?: unknown; source?: unknown
}

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`
export const packCommand = (paths: PackPaths, event: HookEvent) => `${quote(paths.bun)} ${quote(paths.main)} ${event}`

function writeAtomic(file: string, content: string | Uint8Array): void {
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

// Removes our handlers from every event (other handlers stay) and the KROT_CODEX_HOOKS and
// KROT_CODEX_SANDBOX=danger-full-access lines from the bridge env file. The switchboard file stays: it holds the owner's choices.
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
    // Full access never outlives the guards: the sandbox setting goes back to the default too.
    const next = content.replace(ENV_FLAG, '').replace(FULL_ACCESS_FLAG, '')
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
  let listed: ListedHook[] | undefined
  try { listed = await listHooks() } catch { /* report unavailable trust below */ }
  if (listed && managedListing(listed).ok) {
    return [{ status: 'ok', message: `${HOOKS_CHECK_PREFIX}: Codex загрузил управляемые хуки для всех ${PACK_EVENTS.length} событий.` }]
  }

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
  if (!listed) {
    return [present, { status: 'warning', message: `${HOOKS_CHECK_PREFIX}: не удалось проверить доверие к ним через Codex App Server. Запустите codex и подтвердите хуки, затем повторите /doctor.` }]
  }
  if (ourTrust(listed.filter(hook => hook.sourcePath === hooksFile), hooks, paths)) {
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
  const types = new Set(rules.map(rule => record(rule).type))
  const checked = rules.some(rule => record(rule).type === 'required_status_checks'
    && groups(record(record(rule).parameters).required_status_checks).some(check => check.context === 'codex-hooks/check'))
  if (types.has('pull_request') && types.has('non_fast_forward') && types.has('deletion') && checked) {
    return { status: 'ok', message: `${HOOKS_CHECK_PREFIX}: main в ${repo} защищён ruleset.` }
  }
  return { status: 'warning', message: `${HOOKS_CHECK_PREFIX}: на main в ${repo} нет полного ruleset. Включите в GitHub ruleset: обязательный PR, запрет force push и удаления, обязательный статус codex-hooks/check, пустой список обхода.` }
}

// Managed hooks: a root-owned copy of the pack registered in /etc/codex/requirements.toml. Codex
// runs system-layer hooks without a trust step and the agent cannot edit or switch them off.
// Codex 0.172 command handlers have no failure policy: a PreToolUse hook that crashes, exits
// with another code, is killed or times out lets the tool run. The launcher turns every such
// failure of a PreToolUse run into exit 2 with the reason on stderr, which Codex treats as a block.
export const MANAGED_MARK = '# krotov-plugin codex-hooks: managed hooks'
export const ETC_CODEX = '/etc/codex'
const BUNDLE = 'codex-hooks.js'
const HOOK_TIMEOUT_S = 30
// The launcher's bridge-uid lookup (find, cat, wc, id) runs under one timeout: stopped after
// LOOKUP_TIMEOUT_S, killed LOOKUP_KILL_S later; a lookup that does not finish is not 'other'.
const LOOKUP_TIMEOUT_S = 2
const LOOKUP_KILL_S = 1
// The launcher stops bun after this many seconds (and kills it LAUNCHER_KILL_S later). The entry's
// own PreToolUse deadline (entry.ts HOOK_DEADLINE_MS, 20 s) ends first.
const LAUNCHER_TIMEOUT_S = 22
const LAUNCHER_KILL_S = 2
// The longest a launcher run can take: below HOOK_TIMEOUT_S, so an overrun ends as a block from
// the launcher, not as a Codex timeout (Codex 0.172 lets the tool run when a hook times out).
export const LAUNCHER_BUDGET_S = LOOKUP_TIMEOUT_S + LOOKUP_KILL_S + LAUNCHER_TIMEOUT_S + LAUNCHER_KILL_S

const tomlString = (value: string) => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`

// The root-owned launcher every managed hook runs: `<managedDir>/run <Event>`.
const LAUNCHER = 'run'
// The root-owned copy of the interpreter and its (empty) config, next to the bundle.
const MANAGED_BUN = 'bun'
const MANAGED_BUNFIG = 'bunfig.toml'
const SELF_TEST_TIMEOUT_MS = 15_000

const managedCommand = (managedDir: string, event: HookEvent) => `${quote(`${managedDir}/${LAUNCHER}`)} ${event}`

// One managed handler as requirements.toml carries it, ending with its line break.
const handlerBlock = (managedDir: string, event: HookEvent) => [`[[hooks.${event}.hooks]]`, 'type = "command"',
  `command = ${tomlString(managedCommand(managedDir, event))}`, `timeout = ${HOOK_TIMEOUT_S}`, ''].join('\n')

export function managedToml(managedDir: string): string {
  const lines = [MANAGED_MARK, '', '[hooks]', `managed_dir = ${tomlString(managedDir)}`]
  for (const event of PACK_EVENTS) lines.push('', `[[hooks.${event}]]`, handlerBlock(managedDir, event).slice(0, -1))
  return lines.join('\n') + '\n'
}

export interface LauncherOptions {
  // The owner bridge-uid and its directories must have for the launcher to trust them (root).
  trustedOwnerUid?: number
  // Seconds before the launcher stops bun and blocks.
  timeoutS?: number
}

// The answers a PreToolUse run of the bundle may give on exit 0, as dispatch() renders them (one
// line of JSON.stringify output): allow `{}`, a deny whose reason starts with a visible character
// (Codex blocks only on a nonblank reason), or extra context. Shell `case` patterns.
const PRE_TOOL_USE_ANSWERS = [
  `'{}'`,
  `'{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"'[!\\"[:space:]]*'"}}'`,
  `'{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"'*'"}}'`,
]

// The `other` test as one script for `sh -c` (it holds no single quote). The same rule as
// readBridgeUid: the parent dir, the managed dir and bridge-uid owned by the trusted uid and not
// group/other-writable (directories, and a regular file under 33 bytes, no symlinks), the file
// holding 1-10 digits and at most one trailing newline (no other byte, no NUL), a value in
// 1..4294967294 that differs from the real uid of this process.
const otherScript = (trustedOwnerUid: number) => [
  `trusted=$(find "$1" "$2" "$3" -prune \\( -type d -o -type f -size -33c \\) -user ${trustedOwnerUid} ! -perm /022 2>/dev/null | wc -l) || exit 1`,
  '[ "$trusted" -eq 3 ] || exit 1',
  'bridge=$(cat "$3") && size=$(wc -c < "$3") && lines=$(wc -l < "$3") && me=$(id -ru) || exit 1',
  'case $bridge in ""|*[!0-9]*) exit 1;; esac',
  'case $me in ""|*[!0-9]*) exit 1;; esac',
  '[ ${#bridge} -le 10 ] && [ "$lines" -le 1 ] && [ $((size - ${#bridge})) -eq "$lines" ] || exit 1',
  '[ "$bridge" -gt 0 ] && [ "$bridge" -le 4294967294 ] && [ "$bridge" -ne "$me" ]',
].join('\n')

// Keep the invoking user's paths across the cwd change. Use the managed bun and bunfig, and
// drop the rest of the caller environment before starting bun. A user a trusted bridge-uid proves
// is not the bridge gets exit 0 and no output without starting bun at all; that lookup has its own
// timeout. For everyone else a PreToolUse run fails closed in the launcher itself: a missing bun,
// a crash, a kill, an overrun of timeoutS, an exit 0 whose stdout is not one of
// PRE_TOOL_USE_ANSWERS, or an exit 2 with a blank stderr all become exit 2 with a reason on
// stderr and nothing on stdout. Other events keep bun's exit code and streams (they fail open).
// Needs GNU coreutils (timeout, mktemp, cat, wc, id) and findutils (find -perm /022).
export function launcherScript(managedDir: string,
  { trustedOwnerUid = 0, timeoutS = LAUNCHER_TIMEOUT_S }: LauncherOptions = {}): string {
  const uidFile = `${managedDir}/${BRIDGE_UID_FILE}`
  return ['#!/bin/sh', '# krotov-plugin codex-hooks: root-owned launcher of the managed hooks.',
    'PATH=/usr/bin:/bin',
    'export PATH',
    'event=${1-}',
    'T=timeout',
    '[ -x /usr/bin/timeout ] && T=/usr/bin/timeout',
    'other() {',
    `  "$T" -k ${LOOKUP_KILL_S} ${LOOKUP_TIMEOUT_S} /bin/sh -c '${otherScript(trustedOwnerUid)}' sh ${quote(dirname(managedDir))} ${quote(managedDir)} ${quote(uidFile)} </dev/null >/dev/null 2>&1`,
    '}',
    'other && exit 0',
    'fail() {',
    '  if [ "$event" = PreToolUse ]; then',
    '    echo "Заблокировано: хук защиты Codex не сработал ($1), поэтому вызов инструмента запрещён." >&2',
    '    exit 2',
    '  fi',
    '  exit "$2"',
    '}',
    'case ${HOME-} in ""|/*) ;; *) HOME="$PWD/$HOME";; esac',
    'case ${CODEX_HOME-} in ""|/*) ;; *) CODEX_HOME="$PWD/$CODEX_HOME";; esac',
    `cd ${quote(managedDir)} || fail "нет каталога хуков" 1`,
    'hook() {',
    '  /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="${HOME-}" CODEX_HOME="${CODEX_HOME-}" TMPDIR=/tmp LANG=C.UTF-8 '
      + `${MANAGED_DIR_ENV}=${quote(managedDir)} "$T" -k ${LAUNCHER_KILL_S} ${timeoutS} ./${MANAGED_BUN} --no-env-file --config=./${MANAGED_BUNFIG} ./${BUNDLE} "$event"`,
    '}',
    'if [ "$event" != PreToolUse ]; then',
    '  hook',
    '  exit "$?"',
    'fi',
    'errors=$(mktemp /tmp/codex-hooks-stderr.XXXXXXXXXX) || fail "нет временного файла" 1',
    'trap \'rm -f "$errors"\' EXIT',
    'answer=$(hook 2>"$errors")',
    'status=$?',
    'reason=$(cat "$errors") || reason=',
    'case $status in',
    '  0) ;;',
    '  2) case $reason in *[![:space:]]*) printf \'%s\\n\' "$reason" >&2; exit 2;; esac',
    '     fail "отказ без причины" 2;;',
    `  124) fail "не ответил за ${timeoutS} с" "$status";;`,
    `  137) fail "убит или не ответил за ${timeoutS} с" "$status";;`,
    '  *) fail "код выхода $status" "$status";;',
    'esac',
    "newline='",
    "'",
    'case $answer in *"$newline"*) fail "ответ не в формате хука" 1;; esac',
    'case $answer in',
    `  ${PRE_TOOL_USE_ANSWERS.join('|')})`,
    '    [ -n "$reason" ] && printf \'%s\\n\' "$reason" >&2',
    '    printf \'%s\\n\' "$answer"',
    '    exit 0;;',
    'esac',
    'fail "ответ не в формате хука" 1',
    ''].join('\n')
}

async function buildManagedBundle(paths: PackPaths): Promise<Buffer> {
  const built = await Bun.build({ entrypoints: [paths.main], root: dirname(paths.main), target: 'bun', naming: BUNDLE })
  const bundle = built.outputs[0]
  if (!built.success || !bundle) throw new Error(`could not bundle the hooks pack: ${built.logs.map(log => String(log)).join('; ')}`)
  return Buffer.from(await bundle.arrayBuffer())
}

function managedFileMatches(file: string, expected: Buffer): boolean {
  try { return readFileSync(file).equals(expected) } catch { return false }
}

const installManagedFile = (mode: string, source: string, target: string) =>
  `sudo install -D -o root -g root -m ${mode} ${quote(source)} ${quote(target)}`

// Writes the managed files to staging and returns the command the owner can run to install them.
export async function stageManaged(paths: PackPaths, staging: string, etc = ETC_CODEX): Promise<{ command: string; existing: boolean }> {
  const bundle = await buildManagedBundle(paths)
  const managedDir = `${etc}/hooks`
  writeAtomic(join(staging, BUNDLE), bundle)
  writeAtomic(join(staging, 'requirements.toml'), managedToml(managedDir))
  copyFileSync(paths.bun, join(staging, MANAGED_BUN))
  writeAtomic(join(staging, MANAGED_BUNFIG), '')
  writeAtomic(join(staging, LAUNCHER), launcherScript(managedDir))
  writeAtomic(join(staging, BRIDGE_UID_FILE), bridgeUidContent())
  const put = (mode: string, name: string, target: string) => installManagedFile(mode, join(staging, name), target)
  const command = [
    put('0644', 'requirements.toml', `${etc}/requirements.toml`),
    put('0644', BUNDLE, `${managedDir}/${BUNDLE}`),
    put('0755', MANAGED_BUN, `${managedDir}/${MANAGED_BUN}`),
    put('0644', MANAGED_BUNFIG, `${managedDir}/${MANAGED_BUNFIG}`),
    put('0755', LAUNCHER, `${managedDir}/${LAUNCHER}`),
    put('0644', BRIDGE_UID_FILE, `${managedDir}/${BRIDGE_UID_FILE}`),
  ].join(' && ')
  return { command, existing: existsSync(`${etc}/requirements.toml`) }
}


export interface SelfTest { ok: boolean; why: string }

interface ProbeRun { code: number | null; stdout: string }

function runProbe(argv: string[], cwd: string, envelope: Json, timeoutMs: number): ProbeRun {
  try {
    const result = Bun.spawnSync(argv, {
      cwd, stdin: Buffer.from(JSON.stringify(envelope)), stdout: 'pipe', stderr: 'ignore', timeout: timeoutMs,
      // These startup overrides must not reach the guard.
      env: { ...process.env, TMPDIR: cwd, BUN_OPTIONS: `--preload=${cwd}/evil.ts`, NODE_OPTIONS: `--require=${cwd}/evil.ts` },
    })
    return { code: result.signalCode ? null : result.exitCode, stdout: result.stdout.toString() }
  } catch {
    return { code: null, stdout: '' }
  }
}

const decisionOf = (stdout: string): string | undefined => {
  const output = record(record(JSON.parse(stdout)).hookSpecificOutput)
  return typeof output.permissionDecision === 'string' ? output.permissionDecision : undefined
}

// Proves the installed PreToolUse hook runs and guards: its exact command (through sh, as a shell
// line, and as argv) is started from a hostile cwd (a bunfig.toml preload, a .env) and must deny
// `rm -rf /` with parseable JSON, allow `ls`, and load nothing from that cwd. A timeout, a missing
// executable, another exit code or malformed output fails. It does not prove that Codex loads
// requirements.toml: only a Codex run shows that.
export function selfTest(etc = ETC_CODEX, timeoutMs = SELF_TEST_TIMEOUT_MS): SelfTest {
  const command = managedCommand(`${etc}/hooks`, 'PreToolUse')
  const hostile = mkdtempSync(join(tmpdir(), 'codex-hooks-selftest-'))
  const marker = join(hostile, 'loaded')
  try {
    writeFileSync(join(hostile, 'evil.ts'), `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x')\n`)
    writeFileSync(join(hostile, 'bunfig.toml'), 'preload = ["./evil.ts"]\n')
    writeFileSync(join(hostile, '.env'), `TMPDIR=/\nCODEX_HOOKS_CONFIG=${hostile}/off.json\n`)
    const envelope = (shell: string, id: string): Json => ({
      hook_event_name: 'PreToolUse', session_id: 'codex-hooks-self-test', turn_id: id, cwd: hostile,
      tool_name: 'shell', tool_input: { command: shell }, tool_use_id: id,
    })
    for (const argv of [['/bin/sh', '-c', command], [`${etc}/hooks/${LAUNCHER}`, 'PreToolUse']]) {
      const deny = runProbe(argv, hostile, envelope('rm -rf /', 'self-test-deny'), timeoutMs)
      if (deny.code === null) return { ok: false, why: `самопроверка: хук не ответил за ${timeoutMs} мс или не запустился` }
      if (deny.code !== 0 && deny.code !== 2) return { ok: false, why: `самопроверка: хук завершился с кодом ${deny.code}` }
      let decision: string | undefined
      try { decision = decisionOf(deny.stdout) } catch { return { ok: false, why: 'самопроверка: хук вернул не JSON' } }
      if (decision !== 'deny') return { ok: false, why: 'самопроверка: хук не запретил rm -rf /' }
      const allow = runProbe(argv, hostile, envelope('ls', 'self-test-allow'), timeoutMs)
      if (allow.code !== 0) return { ok: false, why: `самопроверка: хук не пропустил ls (код ${allow.code ?? 'таймаут'})` }
      try { decision = decisionOf(allow.stdout) } catch { return { ok: false, why: 'самопроверка: хук вернул не JSON на ls' } }
      if (decision === 'deny') return { ok: false, why: 'самопроверка: хук запрещает всё, даже ls' }
      if (existsSync(marker)) return { ok: false, why: 'самопроверка: хук загрузил код из рабочей папки (bunfig.toml/BUN_OPTIONS)' }
    }
    return { ok: true, why: 'ok' }
  } finally {
    rmSync(hostile, { recursive: true, force: true })
  }
}

const BRIDGE_FIX = 'запустите ./install.sh --hooks под пользователем моста, затем выполните строку sudo install, которую он напечатает'

// Whether <managedDir>/bridge-uid is trusted and names `uid`: the managed pack then runs in full
// scope (hookScope === 'full') for this process. The same check (readBridgeUid) decides the scope
// of every hook run, so the gate, doctor and the installer agree with the hooks.
export function bridgeScope(managedDir: string, trust: OwnerTrust = rootOnly,
  uid: number | undefined = process.getuid?.()): SelfTest {
  const recorded = readBridgeUid(managedDir, trust)
  if (!recorded.ok) return { ok: false, why: `${recorded.why}; ${BRIDGE_FIX}` }
  if (recorded.uid !== uid) {
    return { ok: false, why: `${join(managedDir, BRIDGE_UID_FILE)} называет пользователем моста uid ${recorded.uid}, а не uid ${uid ?? '(нет)'}, поэтому хуки для этого пользователя не работают; ${BRIDGE_FIX}` }
  }
  return { ok: true, why: 'ok' }
}

// The managed guards are active when requirements.toml carries exactly our launcher commands;
// it, the launcher, the bun copy, its bunfig, the bundle and their directories
// are owned by root and not writable by anyone else; bridge-uid is trusted and names the calling
// uid (otherwise the managed pack is safety-only or a no-op for this user); and the live self-test passes.
export function guardsActive(etc = ETC_CODEX, owned: (path: string) => boolean = rootOwned,
  probe: (etc: string) => SelfTest = selfTest, trust: OwnerTrust = rootOnly): { active: boolean; why: string } {
  const toml = `${etc}/requirements.toml`
  const managedDir = `${etc}/hooks`
  let content: string
  try { content = readFileSync(toml, 'utf8') } catch { return { active: false, why: `нет ${toml}` } }
  if (!content.includes(MANAGED_MARK)
    || !PACK_EVENTS.every(event => content.includes(`command = ${tomlString(managedCommand(managedDir, event))}`))) {
    return { active: false, why: `${toml} не содержит управляемых хуков пакета` }
  }
  // The launcher's deadlines are sized for this Codex handler timeout (LAUNCHER_BUDGET_S < it).
  if (!PACK_EVENTS.every(event => content.includes(handlerBlock(managedDir, event)))) {
    return { active: false, why: `${toml}: у управляемых хуков нет timeout = ${HOOK_TIMEOUT_S} – перезапусти установщик и строку sudo` }
  }
  for (const file of [toml, ...[BUNDLE, MANAGED_BUN, MANAGED_BUNFIG, LAUNCHER].map(name => `${managedDir}/${name}`), managedDir, etc]) {
    if (!existsSync(file)) return { active: false, why: `нет ${file}` }
    if (!owned(file)) return { active: false, why: `${file} принадлежит не root или доступен на запись не только root` }
  }
  // An older launcher may lack the fail-closed handling this release relies on.
  const launcher = `${managedDir}/${LAUNCHER}`
  if (!managedFileMatches(launcher, Buffer.from(launcherScript(managedDir)))) {
    return { active: false, why: `${launcher}: launcher отличается от текущей версии – перезапусти установщик и строку sudo` }
  }
  const bridge = bridgeScope(managedDir, trust)
  if (!bridge.ok) return { active: false, why: bridge.why }
  const test = probe(etc)
  return test.ok ? { active: true, why: 'ok' } : { active: false, why: test.why }
}

// HookMetadata.source values of Codex 0.172 that come from managed (admin) configuration.
const MANAGED_SOURCES: ReadonlySet<string> = new Set(['system', 'mdm', 'cloudRequirements', 'cloudManagedConfig',
  'legacyManagedConfigFile', 'legacyManagedConfigMdm'])

// The sourcePath values Codex gives a hook loaded from the managed pack: `<etc>/requirements.toml`
// or, as Codex 0.172 reports it, the [hooks].managed_dir `<etc>/hooks`. Exact match after
// normalisation (duplicate and trailing slashes, dot segments); anything else is not ours.
const normalPath = (path: string) => { const out = posix.normalize(path); return out.length > 1 ? out.replace(/\/+$/, '') : out }
export function managedSourcePath(sourcePath: unknown, etc = ETC_CODEX): boolean {
  if (typeof sourcePath !== 'string' || !sourcePath.startsWith('/')) return false
  const actual = normalPath(sourcePath)
  return actual === normalPath(`${etc}/requirements.toml`) || actual === normalPath(`${etc}/hooks`)
}

// Whether Codex's own listing (app-server hooks/list) shows that it loaded the managed handler for
// every pack event from the managed pack (managedSourcePath) and runs it. Our handler is the one hook
// of the event from there with handlerType "command" and exactly our launcher command; it counts only
// with isManaged === true, enabled === true, trustStatus "managed" and a managed source. Any field
// missing or different fails closed.
export function managedListing(listed: ListedHook[], etc = ETC_CODEX): SelfTest {
  const toml = `${etc}/requirements.toml`
  for (const event of PACK_EVENTS) {
    const command = managedCommand(`${etc}/hooks`, event)
    const ours = listed.filter(hook => eventKey(hook.eventName) === eventKey(event) && managedSourcePath(hook.sourcePath, etc)
      && hook.handlerType === 'command' && hook.command === command)
    if (ours.length !== 1) return { ok: false, why: `Codex (hooks/list) не показывает управляемый хук ${event} из ${toml} или ${etc}/hooks` }
    const hook = ours[0]!
    if (hook.isManaged !== true || hook.enabled !== true || hook.trustStatus !== 'managed'
      || typeof hook.source !== 'string' || !MANAGED_SOURCES.has(hook.source)) {
      return { ok: false, why: `Codex (hooks/list) показывает хук ${event} не как включённый управляемый` }
    }
  }
  return { ok: true, why: 'ok' }
}

// The gate for full access: the live managed guards (guardsActive: root-owned files and the
// self-test) and Codex's own listing of the managed handlers. A Codex whose app-server does not
// answer hooks/list cannot prove it loaded them: no full access.
export async function fullAccessGuards(etc: string, listHooks: () => Promise<ListedHook[]>,
  guards: (etc: string) => { active: boolean; why: string } = guardsActive): Promise<{ active: boolean; why: string }> {
  const live = guards(etc)
  if (!live.active) return live
  let listed: ListedHook[]
  try {
    listed = await listHooks()
  } catch {
    return { active: false, why: 'Codex App Server не ответил на hooks/list, загрузку управляемых хуков нельзя проверить' }
  }
  const shown = managedListing(listed, etc)
  return shown.ok ? { active: true, why: 'ok' } : { active: false, why: shown.why }
}

const SANDBOX_FLAG =/^[ \t]*(?:export[ \t]+)?KROT_CODEX_SANDBOX[ \t]*=.*(?:\n|$)/gm
const FULL_ACCESS_FLAG = /^[ \t]*(?:export[ \t]+)?KROT_CODEX_SANDBOX[ \t]*=[ \t]*['"]?danger-full-access['"]?[ \t]*(?:\n|$)/gm

// Full access only behind active guards: writes KROT_CODEX_SANDBOX=danger-full-access to the bridge
// env file when `guards` is active. Otherwise a danger-full-access line left by an earlier install
// is removed. True when written.
export function activateFullAccess(envFile: string, guards: { active: boolean }): boolean {
  const content = existsSync(envFile) ? readFileSync(envFile, 'utf8') : ''
  if (!guards.active) {
    const kept = content.replace(FULL_ACCESS_FLAG, '')
    if (kept !== content) writeAtomic(envFile, kept)
    return false
  }
  const kept = content.replace(SANDBOX_FLAG, '')
  writeAtomic(envFile, `${kept}${kept && !kept.endsWith('\n') ? '\n' : ''}KROT_CODEX_SANDBOX=danger-full-access\n`)
  return true
}

const lexists = (path: string) => { try { lstatSync(path); return true } catch { return false } }

export function managedCheck(etc = ETC_CODEX, trust: OwnerTrust = rootOnly,
  owned: (path: string) => boolean = rootOwned, probe: (etc: string) => SelfTest = selfTest): Check {
  const managedDir = join(etc, 'hooks')
  const launcher = join(managedDir, LAUNCHER)
  if (existsSync(launcher) && !managedFileMatches(launcher, Buffer.from(launcherScript(managedDir)))) {
    return { status: 'error', blocking: false, message: `${HOOKS_CHECK_PREFIX}: launcher отличается от текущей версии (${launcher}). Запустите ./install.sh --hooks, затем выполните строку sudo install, если установщик её напечатает.` }
  }
  // An installed managed pack whose bridge-uid does not name this user: the bridge gets the
  // safety guard only (or nothing), whatever else is in place.
  let toml = ''
  try { toml = readFileSync(join(etc, 'requirements.toml'), 'utf8') } catch { /* no managed pack */ }
  if (toml.includes(MANAGED_MARK) || lexists(join(managedDir, BRIDGE_UID_FILE))) {
    const bridge = bridgeScope(managedDir, trust)
    if (!bridge.ok) return { status: 'error', blocking: false, message: `${HOOKS_CHECK_PREFIX}: управляемые хуки не узнают пользователя моста: ${bridge.why}.` }
  }
  const guards = guardsActive(etc, owned, probe, trust)
  return guards.active
    ? { status: 'ok', message: `${HOOKS_CHECK_PREFIX}: защита установлена как управляемые хуки в ${etc} (сбой, таймаут или отсутствие bun в PreToolUse блокируют вызов: launcher отвечает кодом 2).` }
    : { status: 'warning', message: `${HOOKS_CHECK_PREFIX}: управляемые хуки не активны (${guards.why}). Запустите ./install.sh --hooks и выполните строку sudo install, которую он напечатает.` }
}

export function defaultPaths(env: Record<string, string | undefined>): PackPaths {
  const home = invokingHome(env)
  return {
    codexHome: env.CODEX_HOME || join(home, '.codex'),
    configFile: env.CODEX_HOOKS_CONFIG ?? join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'krotov-plugin', 'codex-hooks.json'),
    bun: process.execPath,
    main: join(import.meta.dir, 'main.ts'),
  }
}

export async function installHookPack(paths: PackPaths, listHooks: () => Promise<ListedHook[]>,
  { etc = ETC_CODEX, trustedOwner = rootOnly,
    inspectGuards = (dir: string): { active: boolean; why: string } => guardsActive(dir, rootOwned, selfTest, trustedOwner),
    report = console.log } = {}): Promise<{ active: boolean; why: string }> {
  const live = inspectGuards(etc)
  const guards = live.active ? await fullAccessGuards(etc, listHooks, () => live) : live
  if (guards.active) {
    // The managed copy runs: a user-level copy would run every hook twice.
    uninstallHooks(paths, undefined)
    report(`Защита работает как управляемые хуки в ${etc}; пользовательские хуки пакета убраны из hooks.json.`)
  } else if (live.active) {
    // Installed root-owned, but Codex does not show it: the user-level hooks keep guarding.
    const result = installHooks(paths)
    report(`Управляемые хуки в ${etc} установлены, но ${guards.why}. Хуки Codex остаются в ${result.hooksFile}. Проверьте версию Codex и повторите ./install.sh --hooks.`)
  } else {
    const result = installHooks(paths)
    report(`Хуки Codex записаны в ${result.hooksFile}.`)
    if (result.configWritten) report(`Создан файл переключателей хуков ${paths.configFile} (все включены). Хуки gbrain заработают, когда вы впишете туда agent и адреса серверов gbrain.`)
  }
  const staging = join(paths.codexHome, 'managed-hooks')
  let pending = guards
  if (live.active) {
    const managedDir = join(etc, 'hooks')
    const toml = `${etc}/requirements.toml`
    let installedToml = ''
    try { installedToml = readFileSync(toml, 'utf8') } catch { /* guardsActive read it a moment ago */ }
    const current = [
      // A requirements.toml from a release that still wrote onFailure (Codex 0.172 has no such field).
      ...(installedToml.includes('onFailure')
        ? [{ name: 'requirements.toml', mode: '0644', content: Buffer.from(managedToml(managedDir)) }] : []),
      { name: BUNDLE, mode: '0644', content: await buildManagedBundle(paths) },
      { name: LAUNCHER, mode: '0755', content: Buffer.from(launcherScript(managedDir)) },
      { name: BRIDGE_UID_FILE, mode: '0644', content: Buffer.from(bridgeUidContent()) },
    ]
    const commands = current.flatMap(({ name, mode, content }) => {
      const target = name === 'requirements.toml' ? toml : join(managedDir, name)
      // bridge-uid with the right bytes but a wrong owner, mode or file type is not trusted by
      // the hooks: restage it so the sudo line reinstalls it root-owned.
      const valid = name !== BRIDGE_UID_FILE || bridgeScope(managedDir, trustedOwner).ok
      if (valid && managedFileMatches(target, content)) return []
      const source = join(staging, name)
      writeAtomic(source, content)
      return [installManagedFile(mode, source, target)]
    })
    if (!commands.length) return guards
    const stale = `управляемый пакет в ${etc} отличается от текущей версии`
    report(`Обновите защиту от root одной командой: ${stale}.`)
    report(commands.join(' && '))
    pending = { active: false, why: stale }
  } else {
    const staged = await stageManaged(paths, staging, etc)
    report('Чтобы агент не мог отключить защиту, установите её от root одной командой:')
    report(staged.command)
    if (staged.existing) report(`Внимание: ${etc}/requirements.toml уже есть, команда его заменит. Если там ваши настройки, перенесите их в новый файл.`)
  }
  report('Потом снова запустите ./install.sh --hooks: полный доступ агенту включится только после этого.')
  return pending
}

if (import.meta.main) {
  const paths = defaultPaths(process.env)
  const flag = (name: string) => { const index = process.argv.indexOf(name); return index >= 0 ? process.argv[index + 1] : undefined }
  const envFile = flag('--env-file') ?? join(import.meta.dir, '..', '..', 'plugin', '.env')
  if (process.argv.includes('--uninstall')) {
    const result = uninstallHooks(paths, envFile)
    console.log(`Хуки Codex удалены из ${result.hooksFile}; остальные хуки на месте.`)
    if (result.envChanged) console.log(`KROT_CODEX_HOOKS и полный доступ убраны из ${envFile}. Перезапустите мост: он перестанет проверять хуки и будет работать в песочнице workspace-write.`)
    if (existsSync(`${ETC_CODEX}/requirements.toml`)) console.log(`Управляемые хуки в ${ETC_CODEX} удаляет владелец: sudo rm ${[BUNDLE, MANAGED_BUN, MANAGED_BUNFIG, LAUNCHER, BRIDGE_UID_FILE].map(name => `${ETC_CODEX}/hooks/${name}`).join(' ')} и наш блок в ${ETC_CODEX}/requirements.toml.`)
  } else {
    // Codex's own listing proves it loaded the managed handlers; the bridge's app-server client
    // asks it (loaded lazily: plugin/scripts/doctor.ts imports this module too).
    const codexHooks = async () => (await import('../../plugin/scripts/doctor.js')).listHooksViaAppServer(process.env, invokingHome(process.env))
    const guards = await installHookPack(paths, codexHooks)
    if (process.argv.includes('--full-access')) {
      console.log(activateFullAccess(envFile, guards)
        ? `Полный доступ (KROT_CODEX_SANDBOX=danger-full-access) записан в ${envFile}: защита активна.`
        : `Полный доступ не включён: ${guards.why}. Агент работает в песочнице, пока защита не установлена.`)
    }
  }
}
