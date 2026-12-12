import { accessSync, closeSync, constants, existsSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { loadConfig, type RuntimeEnv, RuntimeEnvSchema } from '../src/config.js'
import { type ApprovalSetup, resolveApprovalSetup } from '../src/codex/approval-mode.js'
import { ackReactionMode, parseReactionPalette } from '../src/codex/reactions.js'
import { OWNER_INSTRUCTIONS_CHECK_PREFIX, ownerInstructionChecks, ownerInstructionsHome } from '../src/codex/owner-instructions-lock.js'
import { CodexRpc, object } from '../src/codex/rpc.js'
import { probeSandbox, sandboxFix, sandboxProblem, type SandboxProbe } from '../src/codex/sandbox-probe.js'
import { bridgeUnitName, unitDrift } from '../src/codex/unit-contract.js'
import { checkHooksPack, defaultPaths, listedHooks, managedCheck, managedProblem, rulesetCheck, selfManagedCheck, type Check, type ListedHook } from '../../codex-hooks/src/install.js'
import type { Runner } from '../../codex-hooks/src/types.js'

// A missing executable or other spawn failure is handled like a failed ruleset probe.
const spawnRun: Runner = (argv, options) => {
  try {
    const result = Bun.spawnSync([...argv], { ...(options.cwd ? { cwd: options.cwd } : {}), stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: options.timeoutMs })
    return { code: result.exitCode, stdout: result.stdout.toString() }
  } catch {
    return { code: null, stdout: '' }
  }
}

type TelegramMethod = 'getMe' | 'getWebhookInfo'
type Probes = {
  checkCodex: (env: NodeJS.ProcessEnv, workspace?: string) => Check | Promise<Check>
  telegram: (method: TelegramMethod, token: string) => Promise<Record<string, unknown> | null>
  // Overrides the installed user unit lookup; returns undefined when there is no unit.
  unitFile?: (env: NodeJS.ProcessEnv) => string | undefined
  // Hooks as Codex lists them (App Server hooks/list, trust included); used only with KROT_CODEX_HOOKS=1.
  listHooks?: (env: NodeJS.ProcessEnv, workspace: string) => Promise<ListedHook[]>
  // Whether the managed (root-owned) guards are installed; default reads /etc/codex.
  managedCheck?: () => Check
  // The owner's self-managed switch for this user; default reads /etc/codex. Nothing when not listed.
  selfManagedCheck?: () => Check | undefined
  // Lock status for owner instruction files in the resolved Codex home.
  ownerInstructionChecks?: (codexHome: string) => Check[]
  // Runs one command in the Codex sandbox; not probed when absent.
  sandboxProbe?: (env: NodeJS.ProcessEnv, workspace: string) => Promise<SandboxProbe>
}

function readUnitFile(env: NodeJS.ProcessEnv): string | undefined {
  const base = env.XDG_CONFIG_HOME || (env.HOME ? join(env.HOME, '.config') : undefined)
  if (!base) return
  const path = join(base, 'systemd', 'user', bridgeUnitName(env.KROT_CODEX_SERVICE_NAME))
  if (!existsSync(path)) return
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return
  }
}

// Restart-loop protection of an existing unit: install.sh keeps a changed unit, so drift is reported here.
function unitCheck(text: string, unitName: string): Check {
  const missing = unitDrift(text, unitName)
  return missing.length === 0
    ? { status: 'ok', message: `Служба ${unitName} защищена от бесконечных перезапусков.` }
    : { status: 'warning', message: `Служба ${unitName} без защиты от бесконечных перезапусков. Добавьте строки из examples/krotov-telegram.service: ${missing.join(', ')}; затем systemctl --user daemon-reload.` }
}

function directory(path: string | undefined, writable = true): string | undefined {
  if (!path || !isAbsolute(path)) return
  try {
    if (!statSync(path).isDirectory()) return
    accessSync(path, constants.R_OK | constants.X_OK | (writable ? constants.W_OK : 0))
    return realpathSync(path)
  } catch {
    return
  }
}

function codexEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) =>
    /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_\w+|TMPDIR|TEMP|TMP|CODEX_HOME|USERPROFILE|LOCALAPPDATA|APPDATA|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS)$/i.test(name),
  ))
}

export async function probeProxy(workspace: string, env: NodeJS.ProcessEnv, command: readonly [string, ...string[]]): Promise<Check> {
  const rpc = new CodexRpc(workspace, codexEnv(env), () => undefined, () => undefined, command)
  const timer = setTimeout(() => rpc.close(), 8000)
  try {
    await rpc.initialize()
    const login = await rpc.request('account/read', { refreshToken: false })
    return object(login.account).type === 'chatgpt'
      ? { status: 'ok', message: 'Прокси подключается к App Server. На сервере выполнен вход через ChatGPT.' }
      : { status: 'error', message: 'Прокси подключается, но в App Server нужен вход через ChatGPT.' }
  } catch {
    return { status: 'error', message: 'Прокси не подключился к App Server. Проверьте sudo -n и статус службы.' }
  } finally { clearTimeout(timer); rpc.close() }
}

/** R38 (/doctor tests): starts a separate App Server, completes its initialize handshake and closes it. */
export async function codexHandshake(env: NodeJS.ProcessEnv, workspace: string,
  command: readonly [string, ...string[]] = ['codex', 'app-server', '--listen', 'stdio://']): Promise<void> {
  const rpc = new CodexRpc(workspace, codexEnv(env), () => undefined, () => undefined, command)
  const timer = setTimeout(() => rpc.close(), 8000)
  try {
    await rpc.initialize()
  } finally { clearTimeout(timer); rpc.close() }
}

export async function listHooksViaAppServer(env: NodeJS.ProcessEnv, workspace: string): Promise<ListedHook[]> {
  const rpc = new CodexRpc(workspace, codexEnv(env), () => undefined, () => undefined)
  const timer = setTimeout(() => rpc.close(), 8000)
  try {
    await rpc.initialize()
    return listedHooks(await rpc.request('hooks/list', {}))
  } finally { clearTimeout(timer); rpc.close() }
}

export async function checkCodex(env: NodeJS.ProcessEnv, workspace?: string,
  probe: typeof probeProxy = probeProxy): Promise<Check> {
  if (env.KROT_CODEX_PROXY) {
    if (env.KROT_CODEX_APPROVALS !== '1' || !isAbsolute(env.KROT_CODEX_PROXY) ||
        !Bun.which(env.KROT_CODEX_PROXY)) {
      return { status: 'error', message: 'KROT_CODEX_PROXY требует абсолютный путь к исполняемому файлу и KROT_CODEX_APPROVALS=1.' }
    }
    // Startup refuses the proxy without approval cards: resolve the mode the bridge will run with.
    let cards = false
    try {
      cards = resolveApprovalSetup({
        KROT_CODEX_APPROVALS: env.KROT_CODEX_APPROVALS,
        KROT_CODEX_APPROVAL_MODE: env.KROT_CODEX_APPROVAL_MODE,
      }).cards
    } catch { /* risky without KROT_CODEX_APPROVALS=1: startup fails, so no cards either. */ }
    if (!cards) {
      return { status: 'error', message: 'KROT_CODEX_PROXY работает только с карточками подтверждения: режим never с прокси мост не запустит. Укажите KROT_CODEX_APPROVAL_MODE=standard или risky.' }
    }
    if (!workspace) return { status: 'error', message: 'Нужна доступная рабочая папка для проверки прокси.' }
    return probe(workspace, env, ['/usr/bin/sudo', '-n', '--', env.KROT_CODEX_PROXY])
  }
  const codex = Bun.which('codex')
  if (!codex) return { status: 'error', message: 'Codex CLI не найден в PATH. Установите его и проверьте codex --version.' }
  // The CLI needs its normal login environment, but never the bot credentials.
  const cliEnv = codexEnv(env)
  try {
    const options = { env: cliEnv, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 10_000 } as const
    if (Bun.spawnSync([codex, 'app-server', '--help'], options).exitCode !== 0) {
      return { status: 'error', message: 'Codex app-server недоступен. Обновите Codex CLI и проверьте codex app-server --help.' }
    }
    const login = Bun.spawnSync([codex, 'login', 'status'], options)
    if (login.exitCode === 0 && /ChatGPT/i.test(login.stdout.toString() + login.stderr.toString())) {
      return { status: 'ok', message: 'Codex App Server доступен, CLI сообщает о входе через ChatGPT.' }
    }
    return { status: 'error', message: 'Нужен вход через ChatGPT от пользователя службы. Выполните codex login --device-auth и codex login status.' }
  } catch {
    return { status: 'error', message: 'Не удалось запустить Codex CLI. Проверьте codex --version и права на исполняемый файл.' }
  }
}

async function telegram(method: TelegramMethod, token: string): Promise<Record<string, unknown> | null> {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) return null
  const data = await response.json() as { ok?: boolean; result?: Record<string, unknown> }
  return data.ok ? data.result ?? null : null
}

// Never blocking: an update must still go through, it may carry the fix.
function sandboxCheck(probe: SandboxProbe, fullAccess: boolean): Check {
  const problem = sandboxProblem(probe)
  if (problem) {
    return fullAccess
      ? { status: 'warning', message: `${problem} Ходам владельца с полным доступом она не нужна, но ограниченные ходы команд не выполнят. ${sandboxFix(probe)}` }
      : { status: 'error', blocking: false, message: `${problem} Агент отвечает, но ни одна его команда не запустится. ${sandboxFix(probe)}` }
  }
  return probe.status === 'ok'
    ? { status: 'ok', message: 'Песочница Codex выполняет команды.' }
    : { status: 'warning', message: `Песочницу Codex не удалось проверить (${probe.detail ?? 'нет ответа'}). Попросите бота выполнить команду pwd.` }
}

// The reaction settings; the schema has already validated both, so this only reports them.
function reactionCheck(env: RuntimeEnv): Check {
  const ack = ackReactionMode(env) === 'off'
    ? 'автоматической 👀 на входящие нет (KROT_ACK_REACTION=off)'
    : 'мост ставит 👀 на каждое входящее (KROT_ACK_REACTION=eyes)'
  return { status: 'ok', message: `Реакции: ${ack}; агент сам выбирает из палитры ${parseReactionPalette(env.KROT_REACTION_PALETTE).join(' ')}.` }
}

// The approval mode the bridge will run with, as resolveApprovalSetup decides it.
function approvalModeChecks(env: NodeJS.ProcessEnv, codexHome: string): Check[] {
  let setup: ApprovalSetup
  try {
    setup = resolveApprovalSetup({
      KROT_CODEX_APPROVALS: env.KROT_CODEX_APPROVALS,
      KROT_CODEX_APPROVAL_MODE: env.KROT_CODEX_APPROVAL_MODE,
    })
  } catch {
    return [{ status: 'error', message: 'Для KROT_CODEX_APPROVAL_MODE=risky укажите KROT_CODEX_APPROVALS=1 в plugin/.env.' }]
  }
  if (!setup.cards) {
    const mode: Check = { status: 'ok', message: 'Режим подтверждений: never. Агент работает автономно, без карточек подтверждения; действия, которым нужно подтверждение, не выполняются.' }
    return env.KROT_CODEX_PROXY ? [mode] : [mode, ...httpMcpApprovalWarnings(codexHome)]
  }
  return [setup.risky
    ? { status: 'ok', message: 'Режим подтверждений: risky. Карточки приходят только для рискованных и неясных действий.' }
    : { status: 'ok', message: 'Режим подтверждений: standard. Codex присылает карточку перед действием за пределами песочницы.' }]
}

function httpMcpApprovalWarnings(codexHome: string): Check[] {
  let config: unknown
  try {
    config = Bun.TOML.parse(readFileSync(join(codexHome, 'config.toml'), 'utf8'))
  } catch {
    return []
  }
  const checks: Check[] = []
  for (const [name, entry] of Object.entries(object(object(config).mcp_servers))) {
    const server = object(entry)
    if (typeof server.url === 'string' && server.url && server.enabled !== false &&
        server.default_tools_approval_mode !== 'approve') {
      checks.push({ status: 'warning', message: `HTTP MCP-сервер ${JSON.stringify(name)}: при выключенных подтверждениях задайте default_tools_approval_mode = "approve" в config.toml для этого сервера.` })
    }
  }
  return checks
}

// Two paths of PATH_MAX (4096) with room to spare; an updater's command line is far shorter.
const LAUNCHER_MAX_BYTES = 16_384

/**
 * <checkout> from the command line of the process that started this one. Every updater (update.sh and
 * auto-update.ts, v0.6.3 and older too) uses exactly `bun --env-file=<checkout>/plugin/.env run doctor`
 * with an absolute normalized path; anything else names no checkout.
 */
function launcherCheckout(): string | undefined {
  const bytes = Buffer.alloc(LAUNCHER_MAX_BYTES + 1)
  let size = 0
  try {
    const fd = openSync(`/proc/${process.ppid}/cmdline`, 'r')
    try {
      while (size < bytes.length) {
        const read = readSync(fd, bytes, size, bytes.length - size, null)
        if (read === 0) break
        size += read
      }
    } finally {
      closeSync(fd)
    }
  } catch {
    return
  }
  if (size > LAUNCHER_MAX_BYTES) return
  // Every argument ends with NUL, so the last element is empty.
  const [, option, run, script, end, ...rest] = bytes.toString('utf8', 0, size).split('\0')
  if (!option?.startsWith('--env-file=') || run !== 'run' || script !== 'doctor' || end !== '' || rest.length > 0) return
  const envFile = option.slice('--env-file='.length)
  if (!isAbsolute(envFile) || resolve(envFile) !== envFile || !envFile.endsWith('/plugin/.env')) return
  return directory(resolve(envFile, '..', '..'), false)
}

/**
 * Whether `checkout` is the top of a git worktree that has fetched the release in `stage` and can
 * fast-forward to it. The target is the upstream branch (update.sh) or FETCH_HEAD (auto-update.ts, which
 * may take another branch). Compares every tracked file of the target with the copy; changes nothing in
 * the checkout: the index is a temporary one.
 */
function receivesRelease(env: NodeJS.ProcessEnv, checkout: string, stage: string): boolean {
  let temp: string | undefined
  try {
    temp = mkdtempSync(join(tmpdir(), 'krot-doctor-'))
    // codexEnv drops GIT_DIR and the like: git must find the repository by itself.
    const gitEnv = { ...codexEnv(env), GIT_INDEX_FILE: join(temp, 'index') }
    const git = (cwd: string, ...args: string[]): string | undefined => {
      const result = Bun.spawnSync(['git', '-c', 'core.fsmonitor=false', '-c', 'core.sparseCheckout=false', ...args],
        { cwd, env: gitEnv, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: 30_000 })
      return result.exitCode === 0 ? result.stdout.toString().replace(/\n$/, '') : undefined
    }
    if (git(checkout, 'rev-parse', '--show-toplevel') !== checkout) return false
    const gitDir = git(checkout, 'rev-parse', '--absolute-git-dir')
    if (!gitDir) return false
    return ['@{upstream}', 'FETCH_HEAD'].some(name => {
      const target = git(checkout, 'rev-parse', '--verify', '--quiet', `${name}^{commit}`)
      const staged = [`--git-dir=${gitDir}`, `--work-tree=${stage}`]
      return target !== undefined
        && git(checkout, 'merge-base', '--is-ancestor', 'HEAD', target) !== undefined
        && git(stage, ...staged, 'read-tree', target) !== undefined
        && git(stage, ...staged, 'diff', '--quiet', '--no-ext-diff', '--no-textconv', target, '--') !== undefined
    })
  } catch {
    return false
  } finally {
    if (temp) rmSync(temp, { recursive: true, force: true })
  }
}

/**
 * The checkout an updater is about to update, when this doctor runs from the exported copy of the new
 * release; undefined in a live checkout. User-level hooks name that checkout, not the copy (#38).
 * It always comes from the updater's command line and is verified with git. KROT_LIVE_CHECKOUT, which
 * updaters after v0.6.3 pass, must name the same directory: it never replaces the verified one.
 */
function liveCheckout(env: NodeJS.ProcessEnv, repo: string): string | undefined {
  if (existsSync(join(repo, '.git'))) return
  const checkout = launcherCheckout()
  if (!checkout) return
  if (env.KROT_LIVE_CHECKOUT !== undefined && directory(env.KROT_LIVE_CHECKOUT, false) !== checkout) return
  return receivesRelease(env, checkout, repo) ? checkout : undefined
}

export async function runDoctor(
  env: NodeJS.ProcessEnv,
  probes: Probes = { checkCodex, telegram, sandboxProbe: probeSandbox },
): Promise<Check[]> {
  const checks: Check[] = []
  const report = (passed: boolean, success: string, failure: string) => {
    checks.push(passed ? { status: 'ok', message: success } : { status: 'error', message: failure })
  }
  if (process.getuid?.() === 0) {
    checks.push({ status: 'error', message: 'Запустите doctor от того же непривилегированного пользователя, что и мост.' })
  }
  const unit = (probes.unitFile ?? readUnitFile)(env)
  if (unit !== undefined) checks.push(unitCheck(unit, bridgeUnitName(env.KROT_CODEX_SERVICE_NAME)))

  const parsed = RuntimeEnvSchema.safeParse(env)
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map(issue => issue.path.join('.')))]
    checks.push({ status: 'error', message: `Проверьте переменные в plugin/.env: ${fields.join(', ')}.` })
  }
  let config: ReturnType<typeof loadConfig> | undefined
  if (parsed.success) {
    try {
      config = loadConfig(env)
    } catch {
      checks.push({ status: 'error', message: 'Проверьте JSON и права чтения для TELEGRAM_CONFIG_FILE или config.json в папке состояния.' })
    }
  }
  if (config) {
    checks.push(config.status.thoughts?.enabled
      ? { status: 'ok', message: 'Мысли агента в карточке работы: включены; секреты, токены и пути в них скрываются.' }
      : { status: 'ok', message: 'Мысли агента в карточке работы: выключены. Включить: TELEGRAM_STATUS_THOUGHTS=1 в plugin/.env.' })
  }
  const ownerId = env.TELEGRAM_ALLOWED_USER_IDS?.trim()
  report(Boolean(ownerId && /^[1-9]\d*$/.test(ownerId)
      && ownerId === env.TELEGRAM_ALLOWED_CHAT_IDS?.trim()
      && ownerId === String(config?.allowed_user_ids[0])
      && ownerId === String(config?.allowed_chat_ids[0])),
    'Указан один владелец, ID личного чата совпадает.',
    'Укажите один и тот же числовой ID владельца в TELEGRAM_ALLOWED_USER_IDS и TELEGRAM_ALLOWED_CHAT_IDS.')

  const workspace = directory(config?.workspace_root, !env.KROT_CODEX_PROXY)
  const codexHome = ownerInstructionsHome(env, workspace)
  if (parsed.success) checks.push(...approvalModeChecks(env, codexHome), reactionCheck(parsed.data))
  if (env.KROT_CODEX_PROXY) {
    checks.push({ status: 'info', message: `${OWNER_INSTRUCTIONS_CHECK_PREFIX}lock check does not apply in proxy mode` })
  } else {
    checks.push(...(probes.ownerInstructionChecks ?? ownerInstructionChecks)(codexHome))
  }
  const state = directory(env.TELEGRAM_STATE_DIR)
  report(Boolean(workspace), env.KROT_CODEX_PROXY ? 'Рабочая папка доступна мосту на чтение.' : 'Рабочая папка доступна на запись.',
    'Создайте рабочую папку по абсолютному пути TELEGRAM_WORKSPACE_ROOT и проверьте права.')
  report(Boolean(state), 'Папка состояния доступна на запись.',
    'Создайте приватную папку по абсолютному пути TELEGRAM_STATE_DIR и проверьте права.')
  if (workspace && state) {
    const path = relative(workspace, state)
    report(isAbsolute(path) || path === '..' || path.startsWith(`..${sep}`),
      'Папка состояния находится за пределами рабочей папки.',
      'TELEGRAM_STATE_DIR должен находиться за пределами TELEGRAM_WORKSPACE_ROOT.')
  }
  checks.push(await probes.checkCodex(env, workspace))
  // Set by the bridge when it refused danger-full-access at startup (plugin/src/codex/full-access.ts).
  if (env.KROT_CODEX_SANDBOX_FALLBACK) {
    checks.push({ status: 'error', message: `Полный доступ (KROT_CODEX_SANDBOX=danger-full-access) отключён при запуске моста: ${env.KROT_CODEX_SANDBOX_FALLBACK}. Агент работает в песочнице workspace-write. Запустите ./install.sh --hooks, выполните то, что он напечатает для администратора, ещё раз запустите ./install.sh --hooks и перезапустите мост.` })
  }
  if (probes.sandboxProbe && workspace && !env.KROT_CODEX_PROXY) {
    const fullAccess = env.KROT_CODEX_SANDBOX === 'danger-full-access' && !env.KROT_CODEX_SANDBOX_FALLBACK
    checks.push(sandboxCheck(await probes.sandboxProbe(env, workspace), fullAccess))
  }
  if (env.KROT_CODEX_HOOKS === '1') {
    const list = probes.listHooks ?? listHooksViaAppServer
    const paths = defaultPaths(env)
    const live = liveCheckout(env, resolve(import.meta.dir, '..', '..'))
    checks.push(...await checkHooksPack(live ? { ...paths, main: join(live, 'codex-hooks', 'src', 'main.ts') } : paths,
      () => workspace ? list(env, workspace) : Promise.reject(new Error('no workspace'))))
    // main is protected by GitHub, not by the hooks: warn when the workspace repo has no ruleset.
    checks.push((probes.managedCheck ?? managedCheck)())
    const ruleset = workspace ? rulesetCheck(spawnRun, workspace) : undefined
    if (ruleset) checks.push(ruleset)
  }
  // Said plainly, with or without the hook checks and whatever they found: this user's guard is its own.
  const selfManaged = (probes.selfManagedCheck ?? selfManagedCheck)()
  if (selfManaged) checks.push(selfManaged)

  const token = env.TELEGRAM_BOT_TOKEN
  if (!token || !/^\d+:[\w-]+$/.test(token)) {
    checks.push({ status: 'error', message: 'Укажите токен BotFather в TELEGRAM_BOT_TOKEN.' })
    return checks
  }
  const expectedBotId = parsed.success ? parsed.data.TELEGRAM_EXPECTED_BOT_ID : undefined
  if (!expectedBotId) {
    checks.push({ status: 'error', message: 'Укажите числовой TELEGRAM_EXPECTED_BOT_ID из getMe.' })
  }
  try {
    const bot = await probes.telegram('getMe', token)
    if (typeof bot?.id !== 'number') {
      checks.push({ status: 'error', message: 'Telegram отклонил getMe. Проверьте токен BotFather.' })
      return checks
    }
    report(bot.id === expectedBotId, 'Токен действителен и принадлежит указанному боту.',
      'Токен действителен, но ID бота отличается от TELEGRAM_EXPECTED_BOT_ID. Проверьте пару токен/ID.')
  } catch {
    checks.push({ status: 'error', message: 'Не удалось выполнить getMe. Проверьте DNS и HTTPS-доступ к api.telegram.org.' })
    return checks
  }
  try {
    const webhook = await probes.telegram('getWebhookInfo', token)
    report(webhook?.url === '', 'Telegram webhook отключён, можно использовать polling.',
      'Telegram webhook включён или его статус недоступен. Проверьте getWebhookInfo перед запуском.')
  } catch {
    checks.push({ status: 'error', message: 'Не удалось проверить Telegram webhook. Проверьте сеть и повторите doctor.' })
  }
  return checks
}

export function printDoctorChecks(checks: readonly Check[], log = console.log): number {
  const labels = { ok: 'OK', info: 'ИНФО', warning: 'ВНИМАНИЕ', error: 'ОШИБКА' }
  for (const check of checks) log(`[${labels[check.status]}] ${check.message}`)
  const errors = checks.filter(check => check.status === 'error').length
  log(errors ? `Ошибок: ${errors}. Исправьте их и запустите doctor ещё раз.` : 'Проверка пройдена. Первый ответ проверьте в личном чате бота.')
  return checks.some(check => check.status === 'error' && check.blocking !== false) ? 1 : 0
}

/**
 * The updater runs this doctor from an exported copy of the new release before it applies it. An update.sh
 * without the final check (v0.6.3 and older) ends without a word about the administrator's part, so the
 * notice about it comes from here. A newer one prints the banner itself and sets KROT_FINAL_CHECK_FOLLOWS.
 * Empty when the rerun would have nothing to say. Reads only: the update may still be refused after it.
 */
export async function updateRerunNotice(env: NodeJS.ProcessEnv, repo: string, sandboxProbe: () => Promise<SandboxProbe>): Promise<string[]> {
  if (existsSync(join(repo, '.git')) || env.KROT_FINAL_CHECK_FOLLOWS === '1') return []
  const why = env.KROT_CODEX_HOOKS === '1' ? managedProblem() : undefined
  const reasons = why ? [`Защита от root не подходит к новой версии: ${why}.`] : []
  // The same condition as in setup-final-check.ts: with full access the owner's turns do not use the sandbox.
  if (!env.KROT_CODEX_PROXY && (why || env.KROT_CODEX_SANDBOX !== 'danger-full-access')) {
    const problem = sandboxProblem(await sandboxProbe())
    if (problem) reasons.push(problem)
  }
  if (reasons.length === 0) return []
  const rule = '='.repeat(72)
  return ['', rule, '!!! ПОСЛЕ ЭТОГО ОБНОВЛЕНИЯ НУЖЕН ЕЩЁ ОДИН ШАГ !!!', rule, ...reasons,
    'Когда обновление закончится, запусти ./update.sh ещё раз: он напечатает точные команды для администратора и завершится с кодом 3.',
    'Без них агент работает с ограничениями.', rule, '']
}

if (import.meta.main) {
  let probed: Promise<SandboxProbe> | undefined
  const sandboxProbe = (env: NodeJS.ProcessEnv, workspace: string) => probed ??= probeSandbox(env, workspace)
  const code = printDoctorChecks(await runDoctor(process.env, { checkCodex, telegram, sandboxProbe }))
  // A blocking error stops the update: there is nothing to do after it.
  if (code === 0) {
    const notice = await updateRerunNotice(process.env, resolve(import.meta.dir, '..', '..'),
      () => sandboxProbe(process.env, process.env.TELEGRAM_WORKSPACE_ROOT || process.cwd()))
    for (const line of notice) console.log(line)
  }
  process.exitCode = code
}
