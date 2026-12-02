// Whether the Codex sandbox can run a command at all. On Ubuntu 24.04 the kernel lets only programs
// with an AppArmor profile create user namespaces; neither the bwrap bundled with Codex nor the one of
// the bubblewrap package has one there, so every sandboxed command fails with "bwrap: setting up uid map:
// Permission denied".
// Codex 0.172 runs the bwrap it finds on PATH and its bundled copy only without a usable one. Its binary says:
// "Codex could not find bubblewrap on PATH. [...] Codex will use the bundled bubblewrap in the meantime."
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { codexEnvironment } from './environment.js'
import { CodexRpc, CodexRpcError, LOCAL_CODEX_COMMAND, object } from './rpc.js'
import { workspaceWritePolicy } from './session.js'

/** `unknown`: Codex gave no usable answer, which proves nothing about the sandbox. */
export interface SandboxProbe { status: 'ok' | 'userns' | 'failed' | 'unknown'; detail?: string }

const PROBE_TIMEOUT_MS = 10_000
const USERNS = /uid map|gid map|namespace|RTM_NEWADDR/i

const firstLine = (text: string) => (text.split('\n').map(line => line.trim()).find(Boolean) ?? '').slice(0, 200)
const isUserns = (text: string) => /bwrap|bubblewrap/i.test(text) && USERNS.test(text)

/** Classifies the answer to `command/exec` or the error the request ended with. */
export function classifySandboxProbe(outcome: unknown): SandboxProbe {
  if (outcome instanceof Error) {
    const text = (outcome instanceof CodexRpcError ? outcome.rpcMessage : undefined) ?? outcome.message
    return { status: isUserns(text) ? 'userns' : 'unknown', detail: firstLine(text) }
  }
  const { exitCode, stderr } = object(outcome)
  if (exitCode === 0) return { status: 'ok' }
  if (typeof exitCode !== 'number') return { status: 'unknown', detail: 'no exit code' }
  const text = typeof stderr === 'string' ? stderr : ''
  const line = text.split('\n').find(isUserns)
  return line ? { status: 'userns', detail: firstLine(line) } : { status: 'failed', detail: firstLine(text) || `exit code ${exitCode}` }
}

/**
 * Runs an empty shell command through a separate App Server under the workspace-write policy of owner turns.
 * Never throws. A Codex without `command/exec` ends as `unknown`.
 */
export async function probeSandbox(env: NodeJS.ProcessEnv, workspace: string,
  { command = LOCAL_CODEX_COMMAND, signal }: { command?: readonly [string, ...string[]]; signal?: AbortSignal } = {}): Promise<SandboxProbe> {
  if (signal?.aborted) return { status: 'unknown', detail: 'stopped' }
  const childEnv = Object.fromEntries(Object.entries(env).filter(([name]) => codexEnvironment.test(name)))
  let rpc: CodexRpc | undefined
  const close = () => rpc?.close()
  const timer = setTimeout(close, PROBE_TIMEOUT_MS * 2)
  signal?.addEventListener('abort', close, { once: true })
  try {
    // The constructor starts the process and can throw itself.
    rpc = new CodexRpc(workspace, childEnv, () => undefined, () => undefined, command)
    await rpc.initialize()
    return classifySandboxProbe(await rpc.request('command/exec', {
      command: ['/bin/sh', '-c', 'exit 0'], cwd: workspace, timeoutMs: PROBE_TIMEOUT_MS, sandboxPolicy: workspaceWritePolicy(workspace),
    }))
  } catch (error) {
    return classifySandboxProbe(error)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', close)
    close()
  }
}

/** The bwrap file shipped inside the Codex package that `codex` (a PATH entry) belongs to. */
export function findBundledBwrap(codex: string | null = Bun.which('codex')): string | undefined {
  if (!codex) return undefined
  let real: string
  try { real = realpathSync(codex) } catch { return undefined }
  // npm: the platform package with the binaries is a sibling or a child of @openai/codex.
  const scope = /^(.*\/node_modules\/@openai)\//.exec(real)?.[1]
  const search = (dir: string, depth: number): string | undefined => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return undefined }
    if (entries.some(entry => entry.name === 'bwrap' && entry.isFile())) return join(dir, 'bwrap')
    if (depth === 0) return undefined
    for (const entry of entries) {
      const found = entry.isDirectory() ? search(join(dir, entry.name), depth - 1) : undefined
      if (found) return found
    }
    return undefined
  }
  return search(scope ?? dirname(real), scope ? 8 : 2)
}

/**
 * A bwrap file with its symlinks resolved (AppArmor matches the real path) and who can replace it.
 * `other`: anyone besides root and the bot, a member of the file's or a directory's group included.
 */
export interface Bwrap { path: string; owner: 'root' | 'self' | 'other' }

export function bwrapFile(file: string | null | undefined, uid = process.getuid?.()): Bwrap | undefined {
  if (!file) return undefined
  try {
    const path = realpathSync(file)
    let owner: Bwrap['owner'] = 'root'
    // Whoever owns a directory above the file can replace it as well.
    for (let part = path; ; part = dirname(part)) {
      const stat = statSync(part)
      // The sticky bit keeps others from replacing the entries of a directory; on a file it protects nothing.
      const sticky = stat.isDirectory() && (stat.mode & 0o1000) !== 0
      if ((stat.uid !== 0 && stat.uid !== uid) || (!sticky && (stat.mode & 0o022) !== 0)) return { path, owner: 'other' }
      if (stat.uid !== 0) owner = 'self'
      if (part === dirname(part)) return { path, owner }
    }
  } catch {
    return undefined
  }
}

/** One line for an administrator: an AppArmor profile that allows `userns` for exactly this file. */
export function bwrapProfileCommand(bwrap: string, id: number | 'system'): string | undefined {
  // Other characters are AppArmor globs or variables, or would need quoting in the shell line.
  if (!/^\/[\w./+ -]+$/.test(bwrap) || bwrap.includes('\n')) return undefined
  const name = `krotov-codex-bwrap-${id}`
  const lines = ['abi <abi/4.0>,', 'include <tunables/global>', `profile ${name} "${bwrap}" flags=(unconfined) {`, '  userns,', '}']
  return `printf '%s\\n' ${lines.map(line => `'${line}'`).join(' ')} | sudo tee /etc/apparmor.d/${name} >/dev/null && ` +
    `sudo apparmor_parser -r /etc/apparmor.d/${name}`
}

const SYSTEM_BWRAP = '/usr/bin/bwrap'
// Ours, and the one newer Ubuntu releases ship: a second profile for the same file would conflict with it.
const SYSTEM_PROFILES = ['/etc/apparmor.d/krotov-codex-bwrap-system', '/etc/apparmor.d/bwrap-userns-restrict']

/** What the fix depends on. */
export interface SandboxHost {
  /** kernel.apparmor_restrict_unprivileged_userns=1 */
  restricted: boolean
  /** A profile for the system bwrap is already there. */
  profiled: boolean
  uid: number
  /** The bwrap Codex takes first. */
  onPath?: Bwrap
  bundled?: Bwrap
}

function sandboxHost(): SandboxHost {
  let restricted = false
  try {
    restricted = readFileSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').trim() === '1'
  } catch { /* not a kernel with this restriction */ }
  const onPath = bwrapFile(Bun.which('bwrap'))
  const bundled = bwrapFile(findBundledBwrap())
  return { restricted, profiled: SYSTEM_PROFILES.some(file => existsSync(file)), uid: process.getuid?.() ?? 0,
    ...(onPath ? { onPath } : {}), ...(bundled ? { bundled } : {}) }
}

const ROOT_CAVEAT = 'учтите: файл принадлежит root, бот его не подменит, но создавать через него user namespaces сможет любой пользователь сервера'
const SELF_CAVEAT = 'учтите: этот файл может заменить сам пользователь бота, поэтому профиль снимает запрет user namespaces для всего этого пользователя'

// The administrator's line that makes the bwrap Codex runs work, with its price; undefined when there is none to give.
function bwrapFix({ onPath, bundled, profiled, uid }: SandboxHost): string | undefined {
  const install = 'sudo apt-get install -y bubblewrap'
  if (!onPath) {
    return profiled ? `${install} – затем проверьте /doctor`
      : `${install} && ${bwrapProfileCommand(SYSTEM_BWRAP, 'system')} – ${ROOT_CAVEAT}`
  }
  // With a profile in place a system bwrap that still fails is not the one Codex runs (too old for it): the bundled copy is.
  const target = onPath.owner === 'root' && profiled ? bundled : onPath
  if (!target || target.owner === 'other') return undefined
  const command = bwrapProfileCommand(target.path, target.owner === 'root' && target === onPath ? 'system' : uid)
  return command && `${command} – ${target.owner === 'root' ? ROOT_CAVEAT : SELF_CAVEAT}`
}

/** How to repair a sandbox that failed the probe, as one line. */
export function sandboxFix(probe: SandboxProbe, host: SandboxHost = sandboxHost()): string {
  const guards = 'включите полный доступ с защитой: ./install.sh --hooks и строка sudo install, которую он напечатает'
  if (probe.status !== 'userns' || !host.restricted) {
    return `${guards}. Либо проверьте, разрешены ли на сервере user namespaces для bwrap.`
  }
  const fix = bwrapFix(host)
  return `Ubuntu запрещает bwrap создавать user namespace. Лучше всего ${guards}. ` + (fix
    ? `Либо разрешите песочнице Codex работать, администратор выполняет одну строку: ${fix}.`
    : 'Либо добавьте профиль AppArmor для bwrap, который запускает Codex (README, раздел «Sandbox on Ubuntu 24.04»).')
}

/** The failure as one line, or undefined when the probe did not find one. */
export function sandboxProblem(probe: SandboxProbe): string | undefined {
  return probe.status === 'userns' || probe.status === 'failed'
    ? `Песочница Codex: песочница не может выполнять команды (${probe.detail ?? probe.status}).`
    : undefined
}
