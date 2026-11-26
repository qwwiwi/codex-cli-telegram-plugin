// PreToolUse hooks: 4 safety, 5 git gate, 14a editing on main.
import { gitGate } from './git-gate.js'
import { branchOf, cwdOf, gitView, toplevelOf } from './repo.js'
import { dangerReason } from './safety.js'
import { commandOf, SHELL_TOOLS } from './shell.js'
import { readTurn, updateTurn } from './state.js'
import type { HookContext, HookResult } from './types.js'

export function shellCommand(ctx: HookContext): string | undefined {
  const tool = ctx.input.tool_name
  return typeof tool === 'string' && SHELL_TOOLS.has(tool) ? commandOf(tool, ctx.input.tool_input) : undefined
}

export function safetyHook(ctx: HookContext): HookResult {
  const command = shellCommand(ctx)
  if (!command) return {}
  const reason = dangerReason(command, { cwd: cwdOf(ctx), home: ctx.home, branchOf: dir => branchOf(ctx, dir) })
  return reason ? { deny: reason } : {}
}

export function gitGateHook(ctx: HookContext): HookResult {
  const command = shellCommand(ctx)
  return command ? gitGate(command, gitView(ctx)) : {}
}

const EDIT_TOOLS = new Set(['apply_patch', 'Edit', 'Write', 'MultiEdit'])
const SHELL_EDIT = /\bsed\s+-i\b|\bgit\s+commit\b|\btee\b|(?:^|[^0-9&>])>{1,2}\s*(?!\/dev\/)[\w.~/-]/

export function mainBranchEditHook(ctx: HookContext): HookResult {
  const tool = ctx.input.tool_name
  const command = shellCommand(ctx)
  if (!(typeof tool === 'string' && EDIT_TOOLS.has(tool)) && !(command && SHELL_EDIT.test(command))) return {}
  const top = toplevelOf(ctx, cwdOf(ctx))
  if (!top) return {}
  const branch = branchOf(ctx, top)
  if (branch !== 'main' && branch !== 'master') return {}
  if (readTurn(ctx).editReminded.includes(top)) return {}
  updateTurn(ctx, turn => { turn.editReminded.push(top) })
  return { context: `Ты правишь файлы в ${top} прямо на ветке ${branch}. Сначала создай ветку (git switch -c feature/… или fix/…), правь там и открой PR: в main не пушим.` }
}
