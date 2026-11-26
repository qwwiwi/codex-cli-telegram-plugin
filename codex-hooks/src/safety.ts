// Hook 4 (PreToolUse): the safety guard. Blocks destructive shell commands and printing secret
// files to the model. Fails closed: dispatch.ts turns any exception here into a deny.
import { basename, parseCommand, program, resolveDir, viaXargs, type SimpleCommand, type Word } from './shell.js'

export interface SafetyView {
  cwd: string
  // Expands ~ and $HOME in cd and git -C targets.
  home?: string
  // The checked-out branch of the repository at `dir`, or undefined outside a repository.
  branchOf: (dir: string) => string | undefined
}

const PREFIX = 'Заблокировано защитой: '
const MAIN = new Set(['main', 'master'])
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish'])
const FETCHERS = new Set(['curl', 'wget', 'fetch'])
const READERS = new Set(['cat', 'tac', 'less', 'more', 'head', 'tail', 'bat', 'batcat', 'nl', 'xxd', 'od',
  'hexdump', 'strings', 'base64', 'sed', 'awk', 'gawk', 'grep', 'egrep', 'fgrep', 'rg', 'jq', 'yq', 'cut',
  'sort', 'uniq', 'column', 'diff', 'view', 'vim', 'nano'])
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0', ''])

export function isSecretPath(path: string): boolean {
  const name = basename(path)
  if (/^\.env(?:\.[\w.-]+)?$/.test(name) && !/\.(?:example|sample|template|dist)$/.test(name)) return true
  if (/\.(?:key|pem)$/.test(name) || /^id_(?:rsa|ed25519|ecdsa|dsa)$/.test(name) || name === 'gbrain.env') return true
  return /(?:^|\/)\.?secrets\//.test(path) || path.startsWith('~/.secrets')
}

function flags(args: readonly string[]): Set<string> {
  const set = new Set<string>()
  for (const arg of args) {
    if (arg === '--') break
    if (arg.startsWith('--')) set.add(arg)
    else if (/^-[A-Za-z]+$/.test(arg)) for (const letter of arg.slice(1)) set.add(letter)
  }
  return set
}

function dangerousRmTarget(word: Word): boolean {
  if (word.variable) return true
  const path = word.text.replace(/\/\*$/, '/').replace(/\/+$/, '')
  if (path === '' || path === '~' || path === '*' || word.text === '/') return true
  if (word.tilde && !path.includes('/')) return true
  return /^\/[^/]+$/.test(path)
}

function rmReason(command: SimpleCommand, args: string[], words: Word[]): string | undefined {
  const set = flags(args.slice(1))
  if (!(set.has('r') || set.has('R') || set.has('--recursive'))) return
  const targets = words.slice(1).filter(word => !word.text.startsWith('-'))
  // Under xargs the targets come from stdin and the guard cannot see them.
  if (!viaXargs(command.argv) && !targets.some(dangerousRmTarget)) return
  return 'рекурсивное удаление корня, домашней папки, системного каталога или пути из переменной. Укажи конкретный относительный путь (например ./build).'
}

function gitReason(args: string[], cwd: string, view: SafetyView): string | undefined {
  let i = 1
  let dir = cwd
  while (i < args.length && (args[i] ?? '').startsWith('-')) {
    if (args[i] === '-C') { dir = resolveDir(args[i + 1] ?? '.', dir, view.home ?? ''); i += 2; continue }
    if (args[i] === '-c') { i += 2; continue }
    i++
  }
  const sub = args[i]
  const rest = args.slice(i + 1)
  if (sub === 'push') {
    const set = flags(rest)
    if (set.has('f') || set.has('--force') || [...set].some(flag => flag.startsWith('--force-with-lease') || flag === '--force-if-includes')
      || rest.some(arg => /^\+/.test(arg))) {
      return 'принудительный push (--force / -f / +refspec) переписывает историю на сервере. Сделай обычный push или новую ветку.'
    }
    if (set.has('d') || set.has('--delete') || set.has('--mirror') || set.has('--prune') || rest.some(arg => /^:[^:]/.test(arg))) {
      return 'удаление ветки на удалённом репозитории. Это делает только владелец.'
    }
  }
  if (sub === 'filter-branch' || sub === 'filter-repo' || (sub === 'reflog' && rest[0] === 'expire')) {
    return 'переписывание истории git. Это делает только владелец.'
  }
  const branch = sub === 'reset' || sub === 'rebase' ? view.branchOf(dir) : undefined
  if (sub === 'reset' && rest.includes('--hard') && branch && MAIN.has(branch)) {
    return `git reset --hard на ветке ${branch} стирает работу. Создай ветку или спроси владельца.`
  }
  if (sub === 'rebase' && branch && MAIN.has(branch)) {
    return `rebase на ветке ${branch} переписывает историю. Работай в отдельной ветке.`
  }
  return
}

function ghReason(args: string[]): string | undefined {
  if (args[1] !== 'api') return
  const method = args.findIndex(arg => arg === '-X' || arg === '--method')
  const verb = method >= 0 ? args[method + 1] : args.find(arg => /^(?:-X|--method=)/.test(arg))?.replace(/^(?:-X|--method=)/, '')
  if (verb?.toUpperCase() === 'DELETE' && args.some(arg => /git\/refs\//.test(arg))) {
    return 'удаление ветки на GitHub через API. Это делает только владелец.'
  }
  return
}

const SQL_CLIENT = /(?:^|[\s;&|(/])(?:psql|mysql|mariadb|mongosh|sqlcmd|clickhouse-client|cockroach|supabase\s+db)\b/

function sqlReason(line: string): string | undefined {
  // Only a command line that runs a database client can drop anything; SQL in files or greps is text.
  if (!/\b(?:drop\s+(?:table|database|schema)|truncate)\b/i.test(line) || !SQL_CLIENT.test(line)) return
  const remote: string[] = []
  for (const match of line.matchAll(/\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis):\/\/(?:[^\s'"@/]*@)?([^\s'"/:?]+)/gi)) {
    remote.push(match[1] ?? '')
  }
  for (const match of line.matchAll(/(?:\s-h\s*|--host[=\s]+|\bPGHOST=)['"]?([^\s'"]+)/g)) remote.push(match[1] ?? '')
  const nonLocal = remote.some(host => !LOCAL_HOSTS.has(host.toLowerCase()) && !host.startsWith('/'))
  const viaVariable = /\b(?:psql|mysql|pg_dump|supabase)\b[^\n]*\$\{?[A-Z_]*(?:URL|DSN|URI|DATABASE)/i.test(line)
  if (nonLocal || viaVariable || /\bsupabase\s+db\b/i.test(line)) {
    return 'DROP/TRUNCATE против нелокальной базы данных. Такие операции делает только владелец.'
  }
  return
}

function secretReadReason(args: string[], command: SimpleCommand): string | undefined {
  const name = basename(args[0] ?? '')
  if (name === 'printenv' && (args.length === 1 || args.slice(1).some(arg => /TOKEN|KEY|SECRET|PASS|BEARER/i.test(arg)))) {
    return 'печать переменных окружения покажет ключи. Проверяй наличие переменной без вывода значения.'
  }
  if (!READERS.has(name) || command.stdoutToFile) return
  if (/grep$/.test(name) || name === 'rg') {
    const set = flags(args.slice(1))
    if (set.has('q') || set.has('l') || set.has('L') || set.has('c') || set.has('--quiet')) return
  }
  const secret = args.slice(1).find(arg => !arg.startsWith('-') && isSecretPath(arg))
  if (!secret) return
  return `вывод секретного файла (${basename(secret)}) в ответ. Не печатай .env, *.key, *.pem и ~/.secrets: проверяй наличие ключа без вывода значения.`
}

function pipeToShellReason(command: SimpleCommand, args: string[]): string | undefined {
  const name = basename(args[0] ?? '')
  const shell = name === 'sudo' ? basename(program(args.slice(1))[0] ?? '') : name
  if (SHELLS.has(shell) && command.pipedFrom && FETCHERS.has(command.pipedFrom)) {
    return 'запуск скачанного скрипта (curl | sh). Скачай файл, прочитай его и только потом запускай.'
  }
  if (SHELLS.has(shell) && command.words.some(word => /^(?:<\(|\$\()\s*(?:curl|wget)\b/.test(word.text))) {
    return 'запуск скачанного скрипта без проверки. Скачай файл, прочитай его и только потом запускай.'
  }
  return
}

// The Russian reason to block `line`, or undefined when the command is allowed.
export function dangerReason(line: string, view: SafetyView): string | undefined {
  const sql = sqlReason(line)
  if (sql) return PREFIX + sql
  for (const command of parseCommand(line, view.cwd, view.home ?? '')) {
    const args = program(command.argv)
    const words = command.words.slice(command.argv.length - args.length)
    const name = basename(args[0] ?? '')
    let reason: string | undefined
    if (args.length === 0 && basename(command.argv.find(word => !/^[A-Za-z_]\w*=/.test(word)) ?? '') === 'env') {
      reason = 'печать переменных окружения покажет ключи. Проверяй наличие переменной без вывода значения.'
    } else if (name === 'sudo' || name === 'doas') reason = 'sudo/doas. Агент работает без прав администратора; попроси владельца.'
    else if (name === 'rm') reason = rmReason(command, args, words)
    else if (name === 'git') reason = gitReason(args, command.cwd, view)
    else if (name === 'git-filter-repo') reason = 'переписывание истории git. Это делает только владелец.'
    else if (name === 'gh') reason = ghReason(args)
    reason ??= pipeToShellReason(command, args) ?? secretReadReason(args, command)
    if (reason) return PREFIX + reason
  }
  return
}
