// PostToolUse: the turn record (always on; Stop hooks read it), the check receipt for the git gate,
// backup receipts for the deletion rule, 6 secret warning and 7 activity log. Commands are stored
// only scrubbed (known secret values and token shapes masked).
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { findSecretKinds } from '../../plugin/src/safety/redact.js'
import { callKey, checkScript, shellCommand } from './pre.js'
import { cleanTree, cwdOf, gitOut, toplevelOf } from './repo.js'
import { gitArgs } from './safety.js'
import { scrub } from './secrets.js'
import { basename, normalizePath, parseCommand, program, resolveDir, type SimpleCommand, type Word } from './shell.js'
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
    if (turn.commands.length < 100) turn.commands.push(scrub(ctx, command ?? `tool:${tool}`).slice(0, 300))
    if (top && !turn.repos.includes(top)) turn.repos.push(top)
  })
  return {}
}

// A check receipt needs the pre-run state from PreToolUse (same call), a known exit 0, the same
// HEAD and a clean tree before and after; it names the commit that was checked.
export function recordCheck(ctx: HookContext): HookResult {
  const command = shellCommand(ctx)
  if (!command || !checkScript(command, cwdOf(ctx), ctx.home)) return {}
  const pending = readState(ctx, 'pending-checks')
  const key = callKey(ctx, command)
  const before = record(pending[key])
  if (key in pending) {
    delete pending[key]
    writeState(ctx, 'pending-checks', pending)
  }
  const code = exitCode(ctx.input.tool_response)
  const top = typeof before.top === 'string' ? before.top : undefined
  const sha = typeof before.sha === 'string' ? before.sha : undefined
  const why = !top || !sha ? 'no pre-run state from PreToolUse'
    : code === undefined ? 'tool_response carries no exit code'
      : code !== 0 ? undefined
        : before.clean !== true ? 'the tree was dirty before the run'
          : gitOut(ctx, top, ['rev-parse', 'HEAD']) !== sha ? 'HEAD moved during the run'
            : cleanTree(ctx, top) !== true ? 'the tree is dirty after the run' : 'ok'
  if (why !== 'ok') {
    if (why) ctx.log(`git-gate: check.sh ran, no receipt recorded: ${why}`)
    return {}
  }
  const checks = readState(ctx, 'checks')
  checks[sha as string] = { at: ctx.now(), repo: top }
  writeState(ctx, 'checks', prune(checks, 200))
  return {}
}

const word = (text: string): Word => ({ text, variable: false, tilde: false })

function resolved(item: Word, cwd: string, home: string): string | undefined {
  return item.variable || /[*?[]/.test(item.text) ? undefined : normalizePath(resolveDir(item.text, cwd, home))
}

const inside = (path: string | undefined, root: string) => Boolean(path && path.startsWith(`${root}/`))

// Paths (or db:<name>) a successful command backed up, by the command's shape.
function backedUpBy(ctx: HookContext, command: SimpleCommand): string[] {
  const args = program(command.argv)
  const words = command.words.slice(command.argv.length - args.length)
  const name = basename(args[0] ?? '')
  const home = normalizePath(ctx.home)
  const backups = `${home}/backups`
  let cwd = command.cwd
  const at = (item: Word | undefined) => item ? resolved(item, cwd, ctx.home) : undefined
  const operandsOf = () => words.slice(1).filter(item => !item.text.startsWith('-'))
  if (name === 'tar') {
    let create = false
    let dest: string | undefined
    const sources: string[] = []
    for (let i = 1; i < words.length; i++) {
      const text = words[i]?.text ?? ''
      if (text === '-C' || text === '--directory') { cwd = resolveDir(words[i + 1]?.text ?? '.', cwd, ctx.home); i++; continue }
      if (text === '--create') { create = true; continue }
      if (text === '--file' || text.startsWith('--file=')) { dest = text.startsWith('--file=') ? at(word(text.slice(7))) : at(words[++i]); continue }
      if (text.startsWith('--')) continue
      if (i === 1 || text.startsWith('-')) {
        const letters = text.replace(/^-/, '')
        if (letters.includes('c')) create = true
        if (letters.includes('f')) dest = at(words[++i])
        continue
      }
      const source = at(words[i])
      if (source) sources.push(source)
    }
    return create && inside(dest, backups) ? sources : []
  }
  if (name === 'cp' || name === 'rsync') {
    const options = words.slice(1).filter(item => item.text.startsWith('-')).map(item => item.text)
    if (!options.some(option => option === '--archive' || /^-[a-zA-Z]*a/.test(option))) return []
    const operands = operandsOf()
    const dest = at(operands.at(-1))
    return inside(dest, backups) || dest === backups ? operands.slice(0, -1).map(at).filter((path): path is string => Boolean(path)) : []
  }
  if (name === 'mv') {
    const operands = operandsOf()
    const dest = at(operands.at(-1))
    return inside(dest, `${home}/.trash`) ? operands.slice(0, -1).map(at).filter((path): path is string => Boolean(path)) : []
  }
  if (name === 'pg_dump' || name === 'mysqldump') {
    let dest = command.writes.filter(write => !write.append).map(write => at(write.word)).at(-1)
    let database: string | undefined
    for (let i = 1; i < words.length; i++) {
      const text = words[i]?.text ?? ''
      if (text === '-f' || text === '--file' || text === '--result-file' || text === '-r') { dest = at(words[++i]); continue }
      if (/^--(?:file|result-file)=/.test(text)) { dest = at(word(text.slice(text.indexOf('=') + 1))); continue }
      if (/^-f./.test(text)) { dest = at(word(text.slice(2))); continue }
      if (text === '-d' || text === '--dbname') { database = words[++i]?.text; continue }
      if (text.startsWith('--dbname=')) { database = text.slice(9); continue }
      if (/^-[hUpPW]$|^--(?:host|port|user|username)$/.test(text)) { i++; continue }
      if (text.startsWith('-')) continue
      database ??= text
    }
    return database && inside(dest, backups) ? [`db:${database}`] : []
  }
  if (name === 'git') {
    const { sub, rest, dir } = gitArgs(args, command.cwd, ctx.home)
    const stash = sub === 'stash' && (rest.length === 0 || ['push', 'save'].includes(rest[0] ?? '') || (rest[0] ?? '').startsWith('-'))
    const branch = sub === 'branch' && (rest.find(arg => !arg.startsWith('-')) ?? '').startsWith('backup/')
    const top = stash || branch ? toplevelOf(ctx, dir) : undefined
    return top ? [normalizePath(top)] : []
  }
  return []
}

// After a successful backup command: a receipt per covered path, valid for BACKUP_WINDOW_MS.
export function recordBackup(ctx: HookContext): HookResult {
  const command = shellCommand(ctx)
  if (!command || exitCode(ctx.input.tool_response) !== 0) return {}
  const commands = parseCommand(command, cwdOf(ctx), ctx.home)
  // Only a plain `a && b` chain: exit 0 then means every step succeeded.
  if (commands.some((item, index) => item.tooDeep || (index === 0 ? item.joinedBy !== '' : item.joinedBy !== '&&'))) return {}
  const paths = commands.flatMap(item => backedUpBy(ctx, item))
  if (!paths.length) return {}
  const backups = readState(ctx, 'backups')
  for (const path of paths) backups[path] = { at: ctx.now() }
  writeState(ctx, 'backups', prune(backups, 500))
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
    ...(command ? { command: scrub(ctx, command).slice(0, 300) } : { input: Object.keys(input) }),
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
