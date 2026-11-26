// Hook 5 (PreToolUse): the git gate. Blocks a push to main, a push of any commit without a green
// scripts/check.sh receipt for that exact commit, and a merge whose head commit is not a receipted
// literal sha. Everything it cannot resolve (a ref, a destination, a probe) is denied: fails closed.
import { gitArgs } from './safety.js'
import { basename, program, readCommand, type SimpleCommand } from './shell.js'

export interface GitView {
  cwd: string
  // Expands ~ and $HOME in cd and git -C targets.
  home?: string
  branchOf: (dir: string) => string | undefined
  toplevelOf: (dir: string) => string | undefined
  headOf: (dir: string) => string | undefined
  // `git rev-parse --verify --quiet <rev>` in `dir`: the full sha, or undefined.
  revParse: (dir: string, rev: string) => string | undefined
  // `git config --get-all <key>` in `dir` (empty when unset).
  configGet: (dir: string, key: string) => string[]
  // The upstream of the checked-out branch as `<remote>/<branch>`, or undefined.
  upstreamOf: (dir: string) => string | undefined
  // True when the repository at `toplevel` has an executable scripts/check.sh, false when it has
  // none, undefined when the probe failed (timeout, error).
  hasCheck: (toplevel: string) => boolean | undefined
  // True when scripts/check.sh passed on commit `sha` (recorded by the hooks around the run).
  receipt: (sha: string) => boolean
  // Every commit with a receipt, for matching an abbreviated sha.
  receipts?: () => string[]
}

export interface GateResult { deny?: string; context?: string }

const MAIN = new Set(['main', 'master'])
const PREFIX = 'Заблокировано git-гейтом: '
// git subcommands that create the commit a later push in the same line would send unchecked.
const COMMITTING = new Set(['commit', 'merge', 'am', 'cherry-pick', 'rebase', 'pull', 'revert'])
// Global options that point git at another repository, work tree or ref namespace.
const RELOCATING = /^--(?:git-dir|work-tree|namespace|exec-path=|super-prefix)/
const PUSH_VALUE_OPTIONS = new Set(['--repo', '-o', '--push-option'])
const deny = (text: string): GateResult => ({ deny: PREFIX + text })

function hasReceipt(view: GitView, sha: string): boolean {
  if (view.receipt(sha)) return true
  if (!/^[0-9a-f]{7,39}$/i.test(sha)) return false
  const matches = (view.receipts?.() ?? []).filter(full => full.startsWith(sha.toLowerCase()))
  return matches.length === 1
}

function needsCheck(view: GitView, toplevel: string | undefined, sha: string, action: string): GateResult {
  if (hasReceipt(view, sha)) return {}
  if (toplevel) {
    const present = view.hasCheck(toplevel)
    if (present === undefined) return deny(`не удалось проверить, есть ли scripts/check.sh в ${toplevel}. Повтори команду; если не пройдёт, сообщи владельцу.`)
    if (!present) {
      return { context: `В репозитории ${basename(toplevel)} нет scripts/check.sh: ${action} идёт без проверки. Сообщи владельцу, что проверку пройти нельзя.` }
    }
  }
  return deny(`${action} без зелёного scripts/check.sh на коммите ${sha.slice(0, 7)}. Запусти scripts/check.sh на этом коммите (чистое дерево), дождись exit 0 и повтори.`)
}

const branchName = (ref: string) => ref.replace(/^refs\/heads\//, '').replace(/^heads\//, '')

interface Push { sources: string[]; destinations: string[] }

// The source revisions and destination branches of `git push <rest>`, or a deny.
function pushPlan(rest: string[], dir: string, view: GitView): Push | GateResult {
  const positional: string[] = []
  let remoteOption: string | undefined
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] ?? ''
    if (arg === '--all' || arg === '--mirror' || arg === '--tags' || /^--(?:receive-pack|exec)\b/.test(arg)) {
      return deny(`git push ${arg} нельзя проверить по коммитам. Пушь одну ветку: git push origin <ветка>.`)
    }
    if (PUSH_VALUE_OPTIONS.has(arg)) { if (arg === '--repo') remoteOption = rest[i + 1]; i++; continue }
    if (arg.startsWith('--repo=')) { remoteOption = arg.slice(7); continue }
    if (arg.startsWith('-')) continue
    positional.push(arg)
  }
  const remote = remoteOption ?? positional[0] ?? 'origin'
  const specs = positional.slice(remoteOption ? 0 : 1)
  const branch = view.branchOf(dir)
  const current = branch && branch !== 'HEAD' ? branch : undefined
  if (!specs.length) {
    const configured = view.configGet(dir, `remote.${remote}.push`)
    if (configured.length) specs.push(...configured)
    else {
      if (!current) return deny('push без ветки из отсоединённого HEAD: не понять, куда он уйдёт. Укажи git push origin <коммит>:<ветка>.')
      const upstream = view.upstreamOf(dir)
      const target = upstream?.startsWith(`${remote}/`) ? upstream.slice(remote.length + 1) : current
      return { sources: ['HEAD'], destinations: [target] }
    }
  }
  const plan: Push = { sources: [], destinations: [] }
  for (const raw of specs) {
    const spec = raw.replace(/^\+/, '')
    if (/[*]/.test(spec)) return deny(`refspec с шаблоном (${raw}) нельзя проверить по коммитам. Укажи ветку явно.`)
    const colon = spec.indexOf(':')
    const source = colon < 0 ? spec : spec.slice(0, colon)
    let destination = colon < 0 ? spec : spec.slice(colon + 1)
    if (!source) return deny(`refspec без источника (${raw}) удаляет ветку. Это делает только владелец.`)
    if (colon < 0 && source === 'HEAD') destination = current ?? ''
    destination = branchName(destination)
    if (destination === 'HEAD') destination = current ?? ''
    if (!destination) return deny(`не удалось определить, в какую ветку уйдёт ${raw}. Укажи <коммит>:<ветка> явно.`)
    plan.sources.push(source)
    plan.destinations.push(destination)
  }
  return plan
}

function pushResult(command: SimpleCommand, args: string[], view: GitView, committed: boolean): GateResult {
  const home = view.home ?? ''
  const { rest, dir } = gitArgs(args, command.cwd, home)
  const plan = pushPlan(rest, dir, view)
  if (!('sources' in plan)) return plan
  if (plan.destinations.some(destination => MAIN.has(destination))) {
    return deny('push в main/master запрещён. Создай ветку feature/… или fix/…, запушь её и открой PR.')
  }
  if (committed) {
    return deny('коммит и push в одной команде: новый коммит уйдёт без проверки. Закоммить, запусти scripts/check.sh на новом HEAD, потом push отдельной командой.')
  }
  const toplevel = view.toplevelOf(dir)
  if (!toplevel) return deny(`не удалось определить репозиторий для push (${dir}). Перейди в папку репозитория и повтори.`)
  const context: string[] = []
  for (const source of plan.sources) {
    const sha = view.revParse(toplevel, `${source}^{commit}`)
    if (!sha) return deny(`не удалось определить коммит для ${source}. Проверь имя ветки и повтори.`)
    const result = needsCheck(view, toplevel, sha, 'push')
    if (result.deny) return result
    if (result.context) context.push(result.context)
  }
  return context.length ? { context: [...new Set(context)].join('\n') } : {}
}

function literalSha(value: string | undefined, variable: boolean | undefined, what: string): string | GateResult {
  if (!value) return deny(`${what}. Укажи коммит, на котором прошёл scripts/check.sh.`)
  if (variable || !/^[0-9a-f]{7,40}$/i.test(value)) {
    return deny(`коммит для merge должен быть написан буквально (sha), без $(...) и переменных: ${value}. Подставь sha, на котором прошёл scripts/check.sh.`)
  }
  return value.toLowerCase()
}

function mergeResult(command: SimpleCommand, args: string[], view: GitView): GateResult | undefined {
  const offset = command.argv.length - args.length
  const toplevel = view.toplevelOf(command.cwd)
  if (args[1] === 'pr' && args[2] === 'merge') {
    const flag = args.findIndex(arg => arg === '--match-head-commit' || arg.startsWith('--match-head-commit='))
    const attached = flag >= 0 && (args[flag] ?? '').includes('=')
    const index = attached ? flag : flag + 1
    const value = flag < 0 ? undefined : attached ? (args[flag] ?? '').split('=')[1] : args[flag + 1]
    const sha = literalSha(value, command.words[offset + index]?.variable, 'gh pr merge без --match-head-commit <sha>')
    return typeof sha === 'string' ? needsCheck(view, toplevel, sha, 'merge') : sha
  }
  if (args[1] === 'api' && args.some(arg => /pulls\/\d+\/merge\b/.test(arg))) {
    if (args.some(arg => arg === '--input' || arg.startsWith('--input='))) return deny('gh api …/merge с --input: тело запроса не видно. Передай sha через -f sha=<коммит>.')
    let value: string | undefined
    let variable = false
    args.forEach((arg, i) => {
      const field = ['-f', '-F', '--field', '--raw-field'].includes(arg) ? args[i + 1] : /^--(?:raw-)?field=/.test(arg) ? arg.slice(arg.indexOf('=') + 1) : undefined
      if (field?.startsWith('sha=')) { value = field.slice(4); variable = command.words[offset + i + (field === args[i + 1] ? 1 : 0)]?.variable ?? false }
    })
    const sha = literalSha(value, variable, 'gh api …/pulls/N/merge без -f sha=<коммит>')
    return typeof sha === 'string' ? needsCheck(view, toplevel, sha, 'merge') : sha
  }
  return
}

export function gitGate(line: string, view: GitView): GateResult {
  const home = view.home ?? ''
  const context: string[] = []
  let committed = false
  const reading = readCommand(line, view.cwd, home)
  // An unparsed line naming git or gh is denied by the safety guard's mention rule.
  if (reading.unparsed) return {}
  for (const command of reading.commands) {
    const args = program(command.argv)
    const name = basename(args[0] ?? '')
    let result: GateResult | undefined
    if (name === 'git') {
      const { sub, rest, options } = gitArgs(args, command.cwd, home)
      if (options.some((option, index) => (options[index - 1] === '-c' && /^alias\./i.test(option)) || /^--config-env(?:=|$)/.test(option))) {
        return deny('git -c alias.* / --config-env подменяет команду git. Вызови команду git напрямую.')
      }
      if (sub && COMMITTING.has(sub)) committed = true
      if (sub !== 'push' || rest.includes('--dry-run') || rest.includes('-n')) continue
      if (options.some(option => RELOCATING.test(option))) {
        return deny('push с --git-dir/--work-tree/--namespace/--exec-path нельзя проверить. Перейди в папку репозитория (cd) и повтори.')
      }
      result = pushResult(command, args, view, committed)
    } else if (name === 'gh') {
      result = mergeResult(command, args, view)
    }
    if (result?.deny) return result
    if (result?.context) context.push(result.context)
  }
  return context.length ? { context: context.join('\n') } : {}
}
