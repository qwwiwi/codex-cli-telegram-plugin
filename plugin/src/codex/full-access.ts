// Full access only behind live guards: the sandbox the bridge starts Codex with.
import type { SelfManagedState } from '../../../codex-hooks/src/install.js'
import { sandboxFix, sandboxProblem, type SandboxProbe } from './sandbox-probe.js'
import type { CodexSandboxMode } from './session.js'

export interface SandboxDecision {
  sandbox: CodexSandboxMode | undefined
  // Why a requested danger-full-access was replaced by workspace-write (shown in the log and /doctor).
  fallback?: string
}

/**
 * Resolves the startup sandbox. A requested danger-full-access is kept only when `check` reports
 * the managed guards active (root-owned, self-tested and listed by Codex); a failed or throwing
 * check falls back to workspace-write. Other modes are passed through without a check.
 */
export async function startupSandbox(requested: CodexSandboxMode | undefined,
  check: () => Promise<{ active: boolean; why: string }>): Promise<SandboxDecision> {
  if (requested !== 'danger-full-access') return { sandbox: requested }
  let result: { active: boolean; why: string }
  try {
    result = await check()
  } catch {
    result = { active: false, why: 'проверка защиты не выполнилась' }
  }
  return result.active ? { sandbox: requested } : { sandbox: 'workspace-write', fallback: result.why }
}

/** The journal line about the sandbox this start really uses; `selfManaged`: the owner made this user's guard its own. */
export function sandboxStartupLine(decision: SandboxDecision, selfManaged = false): string {
  const mode = decision.sandbox ?? 'workspace-write'
  const guards = selfManaged ? ' (guard self-managed by this user: not a security boundary)' : ' (managed guards active)'
  const why = decision.fallback !== undefined ? ' (full access refused)' : mode === 'danger-full-access' ? guards : ''
  return `Codex sandbox at startup: ${mode}${why}`
}

/** The journal line for a bridge user whose guard the owner made self-managed; nothing for everyone else. */
export function selfManagedStartupLine(state: SelfManagedState): string | undefined {
  if (!state.listed) return undefined
  return 'Codex guard is SELF-MANAGED by this user (root-set switch): the agent can change or disable it, it is NOT a security boundary. ' +
    (state.problem === undefined ? `Own copy eligible: ${state.copy} (the managed bundle answers when it fails)`
      : `Own copy not eligible (${state.problem}): the managed bundle runs`)
}

/** Commands of the bridge user that bring full access back; the first one prints the sudo line when it is needed. */
export function fullAccessFix(repo: string, unitName: string): string[] {
  const dir = /^[\w./-]+$/.test(repo) ? repo : `'${repo.replaceAll("'", "'\\''")}'`
  return [`cd ${dir} && ./install.sh --hooks`, `systemctl --user restart ${unitName}`]
}

export interface SandboxReport {
  decision: SandboxDecision
  probe: () => Promise<SandboxProbe>
  fix?: (probe: SandboxProbe) => string
  repo: string
  unitName: string
  info: (text: string) => void
  warn: (text: string) => void
  sendOwner: (text: string) => Promise<unknown>
  // The owner's self-managed switch for this user (codex-hooks install.ts selfManagedState).
  selfManaged?: SelfManagedState
}

/**
 * Called once per start. Logs the effective sandbox and sends the owner at most one message: full
 * access was refused, the sandbox the agent works in runs no command, or both.
 */
export async function reportSandboxAtStartup(report: SandboxReport): Promise<void> {
  const { decision, warn } = report
  const selfManaged = report.selfManaged ? selfManagedStartupLine(report.selfManaged) : undefined
  report.info(sandboxStartupLine(decision, selfManaged !== undefined))
  if (selfManaged) warn(selfManaged)
  if (decision.fallback !== undefined) warn(`Full access refused at startup, Codex runs in workspace-write: ${decision.fallback}`)
  let probe: SandboxProbe
  try {
    probe = await report.probe()
  } catch (error) {
    // The refusal below must reach the owner whatever happened to the probe.
    probe = { status: 'unknown', detail: error instanceof Error ? error.message : 'the probe failed' }
  }
  const problem = sandboxProblem(probe)
  if (problem) warn(`Codex sandbox cannot run commands: ${probe.detail ?? probe.status}`)
  else if (probe.status === 'unknown') warn(`Codex sandbox was not verified: ${probe.detail ?? 'no answer'}`)
  const parts: string[] = []
  if (decision.fallback !== undefined) {
    const [install, restart] = fullAccessFix(report.repo, report.unitName)
    parts.push('⚠️ Агент работает с ограничениями: полный доступ отключён, команды идут в песочнице (workspace-write).\n' +
      `Причина: ${decision.fallback}.\n\n` +
      `Как вернуть, на сервере под пользователем моста:\n1. ${install}\n` +
      '2. Выполните от администратора то, что напечатает установщик.\n' +
      `3. Ещё раз: ${install}\n4. ${restart}`)
  }
  // With full access the owner's turns do not use the sandbox: /doctor and the journal are enough.
  if (problem && decision.sandbox !== 'danger-full-access') {
    parts.push(`⚠️ ${problem} Агент отвечает, но ни одна его команда не запустится.\n` +
      `Как исправить: ${report.fix ? report.fix(probe) : sandboxFix(probe)}`)
  }
  if (parts.length) await report.sendOwner(parts.join('\n\n'))
}
