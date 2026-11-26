// Git and file lookups through the context runner. A runner that cannot start throws: the
// fail-closed guards rely on that, so these helpers never swallow exceptions.
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import type { GitView } from './git-gate.js'
import type { SafetyView } from './safety.js'
import { readState } from './state.js'
import type { HookContext } from './types.js'

// The trimmed stdout of a git call that exited 0 ('' for empty output), or undefined on any failure.
export function gitRaw(ctx: HookContext, dir: string, args: string[]): string | undefined {
  const result = ctx.run(['git', '-C', dir, ...args], { timeoutMs: 3000 })
  return result.code === 0 ? result.stdout.trim() : undefined
}

export function gitOut(ctx: HookContext, dir: string, args: string[]): string | undefined {
  return gitRaw(ctx, dir, args) || undefined
}

export const branchOf = (ctx: HookContext, dir: string) => gitOut(ctx, dir, ['rev-parse', '--abbrev-ref', 'HEAD'])
export const toplevelOf = (ctx: HookContext, dir: string) => gitOut(ctx, dir, ['rev-parse', '--show-toplevel'])

// True for a clean tree (no change, no untracked file), false for a dirty one, undefined when git failed.
export function cleanTree(ctx: HookContext, dir: string): boolean | undefined {
  const status = gitRaw(ctx, dir, ['status', '--porcelain'])
  return status === undefined ? undefined : status === ''
}

export function cwdOf(ctx: HookContext): string {
  return typeof ctx.input.cwd === 'string' && ctx.input.cwd ? ctx.input.cwd : ctx.home
}

// `test -x`: exit 0 present, exit 1 absent, anything else (timeout, error) unknown.
export function hasCheck(ctx: HookContext, top: string): boolean | undefined {
  const code = ctx.run(['test', '-x', `${top}/scripts/check.sh`], { timeoutMs: 3000 }).code
  return code === 0 ? true : code === 1 ? false : undefined
}

export function gitView(ctx: HookContext): GitView {
  return {
    cwd: cwdOf(ctx),
    home: ctx.home,
    branchOf: dir => branchOf(ctx, dir),
    toplevelOf: dir => toplevelOf(ctx, dir),
    headOf: dir => gitOut(ctx, dir, ['rev-parse', 'HEAD']),
    revParse: (dir, rev) => gitOut(ctx, dir, ['rev-parse', '--verify', '--quiet', rev]),
    configGet: (dir, key) => (gitOut(ctx, dir, ['config', '--get-all', key]) ?? '').split('\n').filter(Boolean),
    upstreamOf: dir => gitOut(ctx, dir, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']),
    hasCheck: top => hasCheck(ctx, top),
    receipt: sha => sha in readState(ctx, 'checks'),
    receipts: () => Object.keys(readState(ctx, 'checks')),
  }
}

const MAX_SQL_FILE = 1_000_000

// `path` with its deepest existing ancestor (or, without keepLast, itself) resolved through symlinks.
export function resolveReal(path: string, keepLast: boolean): string {
  const cut = path.lastIndexOf('/')
  let head = keepLast ? path.slice(0, cut) || '/' : path
  let tail = keepLast ? path.slice(cut) : ''
  for (;;) {
    try { return `${realpathSync(head).replace(/\/$/, '')}${tail}` || '/' } catch { /* walk up */ }
    if (head === '/' || !head) return path
    const up = head.lastIndexOf('/')
    tail = `${head.slice(up)}${tail}`
    head = head.slice(0, up) || '/'
  }
}

export function safetyView(ctx: HookContext): SafetyView {
  return {
    cwd: cwdOf(ctx),
    home: ctx.home,
    branchOf: dir => branchOf(ctx, dir),
    toplevelOf: dir => toplevelOf(ctx, dir),
    exists: path => { try { lstatSync(path); return true } catch { return false } },
    isDir: path => { try { return statSync(path).isDirectory() } catch { return false } },
    realpath: (path, keepLast) => resolveReal(path, keepLast),
    dirty: dir => { const clean = gitRaw(ctx, dir, ['status', '--porcelain', '--untracked-files=no']); return clean === undefined ? undefined : clean !== '' },
    readFile: path => {
      try { return statSync(path).size <= MAX_SQL_FILE ? readFileSync(path, 'utf8') : undefined } catch { return }
    },
    tmpDirs: ctx.tmpDirs ?? [tmpdir(), '/tmp', '/var/tmp'],
    now: ctx.now,
  }
}
