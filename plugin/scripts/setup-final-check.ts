// The last step of install.sh and update.sh: what still needs an administrator, as a loud banner.
// Exit 0: nothing. Exit 3: the files are in place, but the agent is limited until the printed steps are done.
import { resolve } from 'node:path'
import { defaultPaths, staleManaged, type StagedPack } from '../../codex-hooks/src/install.js'
import { fullAccessFix } from '../src/codex/full-access.js'
import { probeSandbox, sandboxFix, sandboxProblem, type SandboxProbe } from '../src/codex/sandbox-probe.js'
import { bridgeUnitName } from '../src/codex/unit-contract.js'

const ACTION_NEEDED = 3

interface FinalProbes {
  // The broken root pack of this user and the way out (staleManaged).
  stale: () => Promise<(StagedPack & { why: string }) | undefined>
  probe: () => Promise<SandboxProbe>
}

/** The banner lines; empty when the owner has nothing to do. */
export async function finalCheck(env: NodeJS.ProcessEnv, repo: string, probes: FinalProbes): Promise<string[]> {
  const lines: string[] = []
  const unitName = bridgeUnitName(env.KROT_CODEX_SERVICE_NAME)
  const stale = env.KROT_CODEX_HOOKS === '1' ? await probes.stale() : undefined
  if (stale) {
    lines.push(`Защита от root не работает: ${stale.why}.`,
      'Пока она не исправлена, мост не даёт агенту полный доступ и запускает его в песочнице.',
      ...(stale.command !== undefined
        ? ['1. Администратор выполняет одну строку (она заменяет файлы защиты в /etc/codex):', stale.command, ...(stale.manual ? [stale.manual] : [])]
        : [`1. ${stale.manual}`]),
      '2. Затем под пользователем моста:', ...fullAccessFix(repo, unitName))
  }
  // Under full access the owner's turns do not use the sandbox; the bridge reports a refusal itself.
  if (!env.KROT_CODEX_PROXY && (stale || env.KROT_CODEX_SANDBOX !== 'danger-full-access')) {
    const probe = await probes.probe()
    const problem = sandboxProblem(probe)
    if (problem) lines.push(problem, sandboxFix(probe))
  }
  if (lines.length === 0) return []
  const rule = '='.repeat(72)
  return ['', rule, '!!! ТРЕБУЕТСЯ ДЕЙСТВИЕ: без него агент работает с ограничениями !!!', rule, ...lines, rule]
}

if (import.meta.main) {
  const env = process.env
  const lines = await finalCheck(env, resolve(import.meta.dir, '..', '..'), {
    stale: () => staleManaged(defaultPaths(env)),
    probe: () => probeSandbox(env, env.TELEGRAM_WORKSPACE_ROOT || process.cwd()),
  })
  for (const line of lines) console.log(line)
  process.exitCode = lines.length ? ACTION_NEEDED : 0
}
