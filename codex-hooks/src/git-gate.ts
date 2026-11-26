// Hook 5 (PreToolUse): the git gate. Blocks a push to main, a push or `gh pr merge` without a green
// scripts/check.sh receipt for the commit, and a merge without --match-head-commit. Fails closed.
import { basename, parseCommand, program, resolveDir } from './shell.js'

export interface GitView {
  cwd: string
  // Expands ~ and $HOME in cd and git -C targets.
  home?: string
  branchOf: (dir: string) => string | undefined
  toplevelOf: (dir: string) => string | undefined
  headOf: (dir: string) => string | undefined
  // True when the repository at `toplevel` has an executable scripts/check.sh.
  hasCheck: (toplevel: string) => boolean
  // True when scripts/check.sh passed on commit `sha` (recorded by the PostToolUse hook).
  receipt: (sha: string) => boolean
  // Every commit with a receipt, for matching an abbreviated sha.
  receipts?: () => string[]
}

export interface GateResult { deny?: string; context?: string }

const MAIN = new Set(['main', 'master'])
const PREFIX = 'Заблокировано git-гейтом: '
// git subcommands that create the commit a later push in the same line would send unchecked.
const COMMITTING = new Set(['commit', 'merge', 'am', 'cherry-pick', 'rebase', 'pull', 'revert'])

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

function hasReceipt(view: GitView, sha: string): boolean {
  if (view.receipt(sha)) return true
  return /^[0-9a-f]{7,39}$/i.test(sha) && (view.receipts?.() ?? []).some(full => full.startsWith(sha.toLowerCase()))
}

function needsCheck(view: GitView, toplevel: string | undefined, sha: string | undefined, action: string): GateResult {
  if (sha && hasReceipt(view, sha)) return {}
  if (toplevel && !view.hasCheck(toplevel)) {
    return { context: `В репозитории ${basename(toplevel)} нет scripts/check.sh: ${action} идёт без проверки. Сообщи владельцу, что проверку пройти нельзя.` }
  }
  const short = sha ? sha.slice(0, 7) : 'HEAD'
  return { deny: `${PREFIX}${action} без зелёного scripts/check.sh на коммите ${short}. Запусти scripts/check.sh на этом HEAD, дождись exit 0 и повтори.` }
}

// The git subcommand of `args`, its arguments and the directory it runs in (after -C).
function gitCall(args: string[], cwd: string, home: string): { sub: string | undefined; rest: string[]; dir: string } {
  let i = 1
  let dir = cwd
  while (i < args.length && (args[i] ?? '').startsWith('-')) {
    if (args[i] === '-C') { dir = resolveDir(args[i + 1] ?? '.', dir, home); i += 2; continue }
    i += args[i] === '-c' ? 2 : 1
  }
  return { sub: args[i], rest: args.slice(i + 1), dir }
}

export function gitGate(line: string, view: GitView): GateResult {
  const home = view.home ?? ''
  const context: string[] = []
  let committed = false
  for (const command of parseCommand(line, view.cwd, home)) {
    const args = program(command.argv)
    const name = basename(args[0] ?? '')
    let result: GateResult = {}
    if (name === 'git') {
      const { sub, rest, dir } = gitCall(args, command.cwd, home)
      if (sub && COMMITTING.has(sub)) committed = true
      if (sub !== 'push' || rest.includes('--dry-run') || rest.includes('-n')) continue
      if (pushTargetsMain(rest, view.branchOf(dir))) {
        return { deny: `${PREFIX}push в main/master запрещён. Создай ветку feature/… или fix/…, запушь её и открой PR.` }
      }
      if (committed) {
        return { deny: `${PREFIX}коммит и push в одной команде: новый коммит уйдёт без проверки. Закоммить, запусти scripts/check.sh на новом HEAD, потом push отдельной командой.` }
      }
      const toplevel = view.toplevelOf(dir)
      if (!toplevel) return { deny: `${PREFIX}не удалось определить репозиторий для push (${dir}). Перейди в папку репозитория и повтори.` }
      result = needsCheck(view, toplevel, view.headOf(toplevel), 'push')
    } else if (name === 'gh' && args[1] === 'pr' && args[2] === 'merge') {
      const flag = args.findIndex(arg => arg === '--match-head-commit' || arg.startsWith('--match-head-commit='))
      let sha = flag < 0 ? undefined : (args[flag] ?? '').includes('=') ? (args[flag] ?? '').split('=')[1] : args[flag + 1]
      if (!sha) {
        return { deny: `${PREFIX}gh pr merge без --match-head-commit <sha>. Укажи коммит, на котором прошёл scripts/check.sh.` }
      }
      const toplevel = view.toplevelOf(command.cwd)
      // `--match-head-commit "$(git rev-parse HEAD)"`: the value is computed, check the local HEAD.
      if (command.words[command.argv.length - args.length + flag + (sha === args[flag + 1] ? 1 : 0)]?.variable) {
        sha = toplevel ? view.headOf(toplevel) : undefined
      }
      result = needsCheck(view, toplevel, sha, 'merge')
    }
    if (result.deny) return result
    if (result.context) context.push(result.context)
  }
  return context.length ? { context: context.join('\n') } : {}
}
