// PreToolUse hooks: 4 safety, 5 git gate (+ the pre-run state of a check.sh run), 14a editing on
// main, and the turn's repository baseline for the Stop dirty-repo hook.
import { createHash } from 'node:crypto'
import { gitGate } from './git-gate.js'
import { branchOf, cleanTree, cwdOf, gitOut, gitRaw, gitView, safetyView, toplevelOf } from './repo.js'
import { dangerReason } from './safety.js'
import { basename, commandOf, normalizePath, parseCommand, program, resolveDir, SHELL_TOOLS } from './shell.js'
import { prune, readState, readTurn, updateTurn, writeState } from './state.js'
import type { HookContext, HookResult } from './types.js'

export function shellCommand(ctx: HookContext): string | undefined {
  const tool = ctx.input.tool_name
  return typeof tool === 'string' && SHELL_TOOLS.has(tool) ? commandOf(tool, ctx.input.tool_input) : undefined
}

export function safetyHook(ctx: HookContext): HookResult {
  const command = shellCommand(ctx)
  if (!command) return {}
  const reason = dangerReason(command, safetyView(ctx))
  return reason ? { deny: reason } : {}
}

export function gitGateHook(ctx: HookContext): HookResult {
  const command = shellCommand(ctx)
  return command ? gitGate(command, gitView(ctx)) : {}
}

export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')

// The key that ties a PreToolUse to its PostToolUse: the tool call id, else the turn and command.
export function callKey(ctx: HookContext, command: string): string {
  const id = ctx.input.tool_use_id ?? ctx.input.call_id
  return typeof id === 'string' && id ? `id:${id}` : `cmd:${sha256(`${String(ctx.input.turn_id ?? ctx.input.session_id)}\n${cwdOf(ctx)}\n${command}`)}`
}

// The directory and the script path when `line` is exactly a run of scripts/check.sh: optional
// `cd DIR &&` steps, then `scripts/check.sh` or `bash scripts/check.sh` with no argument, option,
// assignment, wrapper, pipe or redirect. Anything else (bash -n, piping, || true) is not a check run.
export function checkScript(line: string, cwd: string, home: string): { dir: string; script: string } | undefined {
  const commands = parseCommand(line, cwd, home)
  const last = commands.at(-1)
  if (!last || last.tooDeep) return
  for (const [index, command] of commands.entries()) {
    const joined = index === 0 ? command.joinedBy === '' : command.joinedBy === '&&'
    if (!joined || command.writes.length || command.reads.length) return
    if (command !== last && !(command.argv[0] === 'cd' && command.argv.length === 2 && !command.words[1]?.variable)) return
  }
  const argv = last.argv
  if (program(argv).length !== argv.length || last.words.some(word => word.variable)) return
  const path = argv.length === 1 ? argv[0] : argv.length === 2 && argv[0] === 'bash' ? argv[1] : undefined
  if (!path || basename(path) !== 'check.sh') return
  return { dir: last.cwd, script: normalizePath(resolveDir(path, last.cwd, home)) }
}

// Before a check.sh run: remember HEAD and whether the tree is clean, so PostToolUse can bind the
// receipt to the commit that was actually checked.
export function checkStartHook(ctx: HookContext): HookResult {
  const command = shellCommand(ctx)
  const run = command ? checkScript(command, cwdOf(ctx), ctx.home) : undefined
  if (!command || !run) return {}
  const top = toplevelOf(ctx, run.dir)
  if (!top || run.script !== `${normalizePath(top)}/scripts/check.sh`) return {}
  const pending = readState(ctx, 'pending-checks')
  pending[callKey(ctx, command)] = { at: ctx.now(), top, sha: gitOut(ctx, top, ['rev-parse', 'HEAD']) ?? null, clean: cleanTree(ctx, top) === true }
  writeState(ctx, 'pending-checks', prune(pending, 50))
  return {}
}

// The first time a turn touches a repository: remember a hash of its uncommitted changes, so Stop
// does not send the agent back for dirt that was there before the turn.
export function repoBaselineHook(ctx: HookContext): HookResult {
  const command = shellCommand(ctx)
  const dir = command ? parseCommand(command, cwdOf(ctx), ctx.home).at(-1)?.cwd ?? cwdOf(ctx) : cwdOf(ctx)
  const top = toplevelOf(ctx, dir)
  if (!top || readTurn(ctx).baseline[top] !== undefined) return {}
  const status = gitRaw(ctx, top, ['status', '--porcelain', '--untracked-files=no'])
  updateTurn(ctx, turn => { turn.baseline[top] = status === undefined ? '' : sha256(status) })
  return {}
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
