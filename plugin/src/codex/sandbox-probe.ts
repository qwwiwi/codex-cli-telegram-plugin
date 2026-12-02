// Whether the Codex sandbox can run a command at all. On Ubuntu 24.04 the kernel lets only programs
// with an AppArmor profile create user namespaces; the bwrap bundled with a per-user Codex has none,
// so every sandboxed command fails with "bwrap: setting up uid map: Permission denied".
import { readdirSync, readFileSync, realpathSync } from 'node:fs'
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
 * Runs /bin/true through a separate App Server under the workspace-write policy of owner turns.
 * Never throws. A Codex without `command/exec` ends as `unknown`.
 */
export async function probeSandbox(env: NodeJS.ProcessEnv, workspace: string,
  { command = LOCAL_CODEX_COMMAND, signal }: { command?: readonly [string, ...string[]]; signal?: AbortSignal } = {}): Promise<SandboxProbe> {
  if (signal?.aborted) return { status: 'unknown', detail: 'stopped' }
  const childEnv = Object.fromEntries(Object.entries(env).filter(([name]) => codexEnvironment.test(name)))
  const rpc = new CodexRpc(workspace, childEnv, () => undefined, () => undefined, command)
  const close = () => rpc.close()
  const timer = setTimeout(close, PROBE_TIMEOUT_MS * 2)
  signal?.addEventListener('abort', close, { once: true })
  try {
    await rpc.initialize()
    return classifySandboxProbe(await rpc.request('command/exec', {
      command: ['/bin/true'], cwd: workspace, timeoutMs: PROBE_TIMEOUT_MS, sandboxPolicy: workspaceWritePolicy(workspace),
    }))
  } catch (error) {
    return classifySandboxProbe(error)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', close)
    rpc.close()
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

/** One line for an administrator: an AppArmor profile that allows `userns` for exactly this file. */
export function bwrapProfileCommand(bwrap: string, uid: number): string | undefined {
  // Other characters are AppArmor globs or variables, or would need quoting in the shell line.
  if (!/^\/[\w./+ -]+$/.test(bwrap) || bwrap.includes('\n')) return undefined
  const name = `krotov-codex-bwrap-${uid}`
  const lines = ['abi <abi/4.0>,', 'include <tunables/global>', `profile ${name} "${bwrap}" flags=(unconfined) {`, '  userns,', '}']
  return `printf '%s\\n' ${lines.map(line => `'${line}'`).join(' ')} | sudo tee /etc/apparmor.d/${name} >/dev/null && ` +
    `sudo apparmor_parser -r /etc/apparmor.d/${name}`
}

function usernsRestricted(): boolean {
  try {
    return readFileSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').trim() === '1'
  } catch {
    return false
  }
}

/** How to repair a sandbox that failed the probe, as one line. */
export function sandboxFix(probe: SandboxProbe): string {
  const guards = 'включите полный доступ с защитой: ./install.sh --hooks и строка sudo install, которую он напечатает'
  if (probe.status !== 'userns' || !usernsRestricted()) {
    return `${guards}. Либо проверьте, разрешены ли на сервере user namespaces для bwrap.`
  }
  const bwrap = findBundledBwrap()
  const command = bwrap ? bwrapProfileCommand(bwrap, process.getuid?.() ?? 0) : undefined
  const profile = command
    ? `Либо разрешите песочнице Codex работать, администратор выполняет одну строку: ${command} – ` +
      'учтите: этот файл может заменить сам пользователь бота, поэтому профиль снимает запрет user namespaces для всего этого пользователя'
    : 'Либо добавьте профиль AppArmor для bwrap из пакета Codex (README, раздел «Sandbox on Ubuntu 24.04»)'
  return `Ubuntu запрещает bwrap создавать user namespace. Лучше всего ${guards}. ${profile}.`
}

/** The failure as one line, or undefined when the probe did not find one. */
export function sandboxProblem(probe: SandboxProbe): string | undefined {
  return probe.status === 'userns' || probe.status === 'failed'
    ? `Песочница Codex: песочница не может выполнять команды (${probe.detail ?? probe.status}).`
    : undefined
}
