// The startup forward proof (958 item 1): a forward discussion runs on the owner's app-server, where
// the permission hook is the only gate on inherited MCP servers. It opens as a Codex thread only after
// the owner's configured codex-permission-hook command, run once on a fixture tool call of a proof
// thread the bridge answers as a guest, came back denied and the bridge's thread-role endpoint saw that
// denial (the same evidence as the multi-user hook proof, multiuser-readiness.ts HookDenials).

import { randomUUID } from 'node:crypto'

import type { HookDenials } from './multiuser-readiness.js'
import { ownerPermissionHookCommand } from './public-home.js'
import { object } from './rpc.js'

const PENDING = 'Обсуждение пересланных сообщений пока недоступно: идёт проверка хука разрешений Codex. ' +
  'Перешли пост ещё раз через минуту.'
const REFUSED = 'Обсуждение пересланных сообщений выключено: мост не убедился, что хук разрешений Codex ' +
  'запрещает инструменты в таком чате. Настройте codex-permission-hook с портом и файлом токена ' +
  '(docs/claude-compatibility.md) и перезапустите мост.'
const REFUSED_RELAY = 'Обсуждение пересланных сообщений выключено: мост не может проверить хук разрешений ' +
  'на сервере Codex, запущенном через root relay.'

export interface ForwardProofInput {
  /** The direct app-server's CODEX_HOME whose config.toml or hooks.json names the permission hook. */
  codexHome: string
  /** The root relay does not attest to the app-server's hook configuration. */
  rootRelay: boolean
  /** The bridge's own bun (process.execPath): the hook runs on it, never on the executable the config names. */
  bun: string
  denials: HookDenials
  timeoutMs: number
}

type State = { kind: 'pending' } | { kind: 'ready' } | { kind: 'refused'; reason: string; problem: string }

export class ForwardGuard {
  private state: State = { kind: 'pending' }
  private readonly proofThreads = new Set<string>()

  /** Undefined once the proof passed; otherwise the owner notice of a refused forward discussion. */
  get problem(): string | undefined {
    return this.state.kind === 'ready' ? undefined : this.state.kind === 'pending' ? PENDING : this.state.problem
  }

  /** Why the proof failed, for the log; undefined while pending or after a pass. */
  get reason(): string | undefined {
    return this.state.kind === 'refused' ? this.state.reason : undefined
  }

  /** Proof threads are guests for the thread-role endpoint. */
  isProofThread(threadId: string): boolean {
    return this.proofThreads.has(threadId)
  }

  /** Runs the proof once; never throws. Any failure leaves forward discussions refused until a restart. */
  async prove(input: ForwardProofInput): Promise<void> {
    if (this.state.kind !== 'pending') return
    if (input.rootRelay) {
      this.state = { kind: 'refused', reason: 'Cannot verify the root relay app-server hook configuration', problem: REFUSED_RELAY }
      return
    }
    const reason = await this.run(input).catch((error: unknown) =>
      'The forward hook proof failed: ' + (error instanceof Error ? error.message : String(error)))
    this.state = reason === undefined ? { kind: 'ready' } : { kind: 'refused', reason, problem: REFUSED }
  }

  private async run(input: ForwardProofInput): Promise<string | undefined> {
    const command = ownerPermissionHookCommand(input.codexHome).split(' ')
    const threadId = 'forward-proof-' + randomUUID()
    this.proofThreads.add(threadId)
    const fixture = {
      hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'true' }, cwd: '/',
      session_id: threadId, turn_id: 'forward-proof', tool_use_id: 'forward-proof',
    }
    const child = Bun.spawn([input.bun, ...command.slice(1)], {
      stdin: Buffer.from(JSON.stringify(fixture)), stdout: 'pipe', stderr: 'ignore',
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...(process.env.HOME ? { HOME: process.env.HOME } : {}) },
    })
    const timer = setTimeout(() => child.kill(), input.timeoutMs)
    try {
      const out = await new Response(child.stdout).text()
      await child.exited
      let decision: unknown
      try {
        decision = object(object(JSON.parse(out)).hookSpecificOutput).permissionDecision
      } catch {
        return 'The permission hook printed no decision for the forward proof call'
      }
      if (decision !== 'deny') return 'The permission hook did not deny the forward proof call'
      if (!input.denials.seen(threadId)) {
        return 'The permission hook denied the forward proof call without asking this bridge (port or token do not match)'
      }
      return undefined
    } finally {
      clearTimeout(timer)
    }
  }
}
