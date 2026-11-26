// Hook 5 (PreToolUse): the git gate. Blocks a push to main, a push or `gh pr merge` without a green
// scripts/check.sh receipt for the commit, and a merge without --match-head-commit. Fails closed.
import { basename, parseCommand, program } from './shell.js'

export interface GitView {
  cwd: string
  branchOf: (dir: string) => string | undefined
  toplevelOf: (dir: string) => string | undefined
  headOf: (dir: string) => string | undefined
  // True when the repository at `toplevel` has an executable scripts/check.sh.
  hasCheck: (toplevel: string) => boolean
  // True when scripts/check.sh passed on commit `sha` (recorded by the PostToolUse hook).
  receipt: (sha: string) => boolean
}

export interface GateResult { deny?: string; context?: string }

const MAIN = new Set(['main', 'master'])
const PREFIX = 'Заблокировано git-гейтом: '

function pushTargetsMain(rest: string[], branch: string | undefined): boolean {
  const positional = rest.filter(arg => !arg.startsWith('-'))
  if (rest.includes('--all')) return true
  const refspecs = positional.slice(1)
  if (refspecs.length === 0) return Boolean(branch && MAIN.has(branch))
  return refspecs.some(spec => {
    const target = (spec.includes(':') ? spec.slice(spec.indexOf(':') + 1) : spec).replace(/^refs\/heads\//, '')
    return MAIN.has(target) || (target === 'HEAD' && Boolean(branch && MAIN.has(branch)))
  })
}

function needsCheck(view: GitView, toplevel: string | undefined, sha: string | undefined, action: string): GateResult {
  if (!toplevel) return {}
  if (!view.hasCheck(toplevel)) {
    return { context: `В репозитории ${basename(toplevel)} нет scripts/check.sh: ${action} идёт без проверки. Сообщи владельцу, что проверку пройти нельзя.` }
  }
  if (sha && view.receipt(sha)) return {}
  const short = sha ? sha.slice(0, 7) : 'HEAD'
  return { deny: `${PREFIX}${action} без зелёного scripts/check.sh на коммите ${short}. Запусти scripts/check.sh на этом HEAD, дождись exit 0 и повтори.` }
}

export function gitGate(line: string, view: GitView): GateResult {
  const context: string[] = []
  for (const command of parseCommand(line, view.cwd)) {
    const args = program(command.argv)
    const name = basename(args[0] ?? '')
    let result: GateResult = {}
    if (name === 'git') {
      let i = 1
      let dir = command.cwd
      while (i < args.length && (args[i] ?? '').startsWith('-')) {
        if (args[i] === '-C') { dir = args[i + 1] ?? dir; i += 2; continue }
        i += args[i] === '-c' ? 2 : 1
      }
      if (args[i] !== 'push') continue
      const rest = args.slice(i + 1)
      if (rest.includes('--dry-run') || rest.includes('-n')) continue
      if (pushTargetsMain(rest, view.branchOf(dir))) {
        return { deny: `${PREFIX}push в main/master запрещён. Создай ветку feature/… или fix/…, запушь её и открой PR.` }
      }
      const toplevel = view.toplevelOf(dir)
      result = needsCheck(view, toplevel, toplevel ? view.headOf(toplevel) : undefined, 'push')
    } else if (name === 'gh' && args[1] === 'pr' && args[2] === 'merge') {
      const flag = args.findIndex(arg => arg === '--match-head-commit' || arg.startsWith('--match-head-commit='))
      const sha = flag < 0 ? undefined : (args[flag] ?? '').includes('=') ? (args[flag] ?? '').split('=')[1] : args[flag + 1]
      if (!sha) {
        return { deny: `${PREFIX}gh pr merge без --match-head-commit <sha>. Укажи коммит, на котором прошёл scripts/check.sh.` }
      }
      result = needsCheck(view, view.toplevelOf(command.cwd), sha, 'merge')
    }
    if (result.deny) return result
    if (result.context) context.push(result.context)
  }
  return context.length ? { context: context.join('\n') } : {}
}
