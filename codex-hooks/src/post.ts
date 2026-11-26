// PostToolUse: the turn record (always on; Stop hooks read it), the check receipt for the git gate,
// 6 secret warning and 7 activity log.
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { findSecretKinds, redactSecrets } from '../../plugin/src/safety/redact.js'
import { cwdOf, gitOut, toplevelOf } from './repo.js'
import { shellCommand } from './pre.js'
import { basename, parseCommand, program } from './shell.js'
import { prune, readState, updateTurn, writeState } from './state.js'
import { record, type HookContext, type HookResult } from './types.js'

// The exit code of a finished tool call, or undefined when the response does not say.
export function exitCode(response: unknown): number | undefined {
  const value = record(response)
  for (const key of ['exit_code', 'exitCode', 'exit_status']) {
    if (typeof value[key] === 'number') return value[key] as number
  }
  const metadata = record(value.metadata)
  if (typeof metadata.exit_code === 'number') return metadata.exit_code
  const output = typeof response === 'string' ? response : typeof value.output === 'string' ? value.output : ''
  const match = /(?:Process exited with code|Exit code:)\s*(\d+)/.exec(output)
  return match ? Number(match[1]) : undefined
}

function commandDir(ctx: HookContext, command: string): string {
  const parsed = parseCommand(command, cwdOf(ctx), ctx.home)
  return parsed.at(-1)?.cwd ?? cwdOf(ctx)
}

export function recordTurn(ctx: HookContext): HookResult {
  const command = shellCommand(ctx)
  const tool = typeof ctx.input.tool_name === 'string' ? ctx.input.tool_name : 'tool'
  const dir = command ? commandDir(ctx, command) : cwdOf(ctx)
  const top = toplevelOf(ctx, dir)
  updateTurn(ctx, turn => {
    turn.tools += 1
    if (turn.commands.length < 100) turn.commands.push((command ?? `tool:${tool}`).slice(0, 300))
    if (top && !turn.repos.includes(top)) turn.repos.push(top)
  })
  return {}
}

// Programs that may run check.sh so that its exit code is the command's exit code.
const CHECK_RUNNERS = new Set(['check.sh', 'bash', 'sh', 'zsh', 'agent-jobs'])

// True when the line ends by running check.sh itself: not reading it, not piping its output into
// another program and not hiding its failure behind `|| ...`.
export function runsCheck(command: string, cwd: string): boolean {
  const commands = parseCommand(command, cwd)
  const last = commands.filter(item => item.joinedBy !== '||').at(-1)
  if (!last || commands.at(-1) !== last) return false
  const args = program(last.argv)
  return CHECK_RUNNERS.has(basename(args[0] ?? '')) && args.some(arg => basename(arg) === 'check.sh')
}

export function recordCheck(ctx: HookContext): HookResult {
  const command = shellCommand(ctx)
  if (!command || !runsCheck(command, cwdOf(ctx))) return {}
  const code = exitCode(ctx.input.tool_response)
  if (code === undefined) ctx.log('git-gate: check.sh ran, but tool_response carries no exit code; no receipt recorded')
  if (code !== 0) return {}
  const top = toplevelOf(ctx, commandDir(ctx, command))
  const head = top ? gitOut(ctx, top, ['rev-parse', 'HEAD']) : undefined
  if (!top || !head) return {}
  const checks = readState(ctx, 'checks')
  checks[head] = { at: ctx.now(), repo: top }
  writeState(ctx, 'checks', prune(checks, 200))
  return {}
}

export function secretWarningHook(ctx: HookContext): HookResult {
  const response = ctx.input.tool_response
  const kinds = findSecretKinds(typeof response === 'string' ? response : JSON.stringify(response ?? ''))
  if (!kinds.length) return {}
  return { context: `В выводе инструмента похоже есть секрет (${kinds.join(', ')}). Не повторяй его в ответе, не пересылай в Telegram и не сохраняй в файлы; если нужно сослаться, пиши [REDACTED].` }
}

export function activityLogHook(ctx: HookContext): HookResult {
  const command = shellCommand(ctx)
  const input = record(ctx.input.tool_input)
  const entry = {
    at: new Date(ctx.now()).toISOString(),
    session: ctx.input.session_id,
    turn: ctx.input.turn_id,
    tool: ctx.input.tool_name,
    cwd: ctx.input.cwd,
    ...(command ? { command: redactSecrets(command).slice(0, 300) } : { input: Object.keys(input) }),
    exit: exitCode(ctx.input.tool_response),
  }
  const line = JSON.stringify(entry) + '\n'
  mkdirSync(ctx.stateDir, { recursive: true, mode: 0o700 })
  const file = join(ctx.stateDir, 'activity.jsonl')
  let size = 0
  try { size = statSync(file).size } catch { /* first line */ }
  if (size > 0 && size + Buffer.byteLength(line) > ctx.config.activityMaxBytes) renameSync(file, `${file}.1`)
  appendFileSync(file, line, { mode: 0o600 })
  return {}
}
