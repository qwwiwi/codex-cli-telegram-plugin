// Git lookups through the context runner. A runner that cannot start throws: the fail-closed
// guards rely on that, so these helpers never swallow exceptions.
import type { GitView } from './git-gate.js'
import { readState } from './state.js'
import type { HookContext } from './types.js'

export function gitOut(ctx: HookContext, dir: string, args: string[]): string | undefined {
  const result = ctx.run(['git', '-C', dir, ...args], { timeoutMs: 3000 })
  return result.code === 0 ? result.stdout.trim() || undefined : undefined
}

export const branchOf = (ctx: HookContext, dir: string) => gitOut(ctx, dir, ['rev-parse', '--abbrev-ref', 'HEAD'])
export const toplevelOf = (ctx: HookContext, dir: string) => gitOut(ctx, dir, ['rev-parse', '--show-toplevel'])

export function cwdOf(ctx: HookContext): string {
  return typeof ctx.input.cwd === 'string' && ctx.input.cwd ? ctx.input.cwd : ctx.home
}

export function gitView(ctx: HookContext): GitView {
  return {
    cwd: cwdOf(ctx),
    home: ctx.home,
    branchOf: dir => branchOf(ctx, dir),
    toplevelOf: dir => toplevelOf(ctx, dir),
    headOf: dir => gitOut(ctx, dir, ['rev-parse', 'HEAD']),
    hasCheck: top => ctx.run(['test', '-x', `${top}/scripts/check.sh`], { timeoutMs: 3000 }).code === 0,
    receipt: sha => sha in readState(ctx, 'checks'),
    receipts: () => Object.keys(readState(ctx, 'checks')),
  }
}
