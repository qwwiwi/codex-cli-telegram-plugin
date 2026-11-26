// Hook 4 (PreToolUse): the safety guard. Blocks destructive shell commands, deletion without a
// backup and printing secret files to the model. Fails closed: dispatch.ts turns any exception here
// into a deny, and a probe that cannot answer counts as the unsafe answer.
import { basename, guardedMention, normalizePath, program, readCommand, resolveDir, SHELLS, viaXargs, type SimpleCommand, type Word } from './shell.js'

export interface SafetyView {
  cwd: string
  // Expands ~ and $HOME in cd and git -C targets; the home directory is never deleted.
  home?: string
  // The checked-out branch of the repository at `dir`, or undefined outside a repository.
  branchOf: (dir: string) => string | undefined
  // Probes for the deletion rule. A missing probe or an undefined answer is the unsafe answer.
  exists?: (path: string) => boolean
  dirty?: (dir: string) => boolean | undefined
  ignored?: (path: string) => boolean | undefined
  // True when a backup receipt younger than BACKUP_WINDOW_MS names exactly this path (or db:<name>).
  backedUp?: (path: string) => boolean
  toplevelOf?: (dir: string) => string | undefined
  readFile?: (path: string) => string | undefined
  // System temp directories ($TMPDIR, os.tmpdir()); /tmp and /var/tmp always count.
  tmpDirs?: string[]
  now?: () => number
}

export const BACKUP_WINDOW_MS = 60 * 60_000
const PREFIX = 'Заблокировано защитой: '
const MAIN = new Set(['main', 'master'])
const FETCHERS = new Set(['curl', 'wget', 'fetch'])
const READERS = new Set(['cat', 'tac', 'less', 'more', 'head', 'tail', 'bat', 'batcat', 'nl', 'xxd', 'od',
  'hexdump', 'strings', 'base64', 'sed', 'awk', 'gawk', 'grep', 'egrep', 'fgrep', 'rg', 'jq', 'yq', 'cut',
  'sort', 'uniq', 'column', 'diff', 'view', 'vim', 'nano'])
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0', ''])
const ESCALATION = new Set(['sudo', 'doas', 'su', 'pkexec', 'run0'])
const BUSYBOX_DENY = new Set(['sh', 'ash', 'hush', 'bash', 'su', 'dd', 'mkfs', 'fdisk', 'init', 'reboot', 'poweroff', 'halt'])
const SYSTEM = ['/usr', '/etc', '/var', '/opt', '/boot', '/lib', '/lib64', '/bin', '/sbin', '/root', '/home', '/srv', '/proc', '/sys', '/dev', '/snap']
const SCRATCH_DIRS = new Set(['node_modules', 'dist', 'build', '.next', 'target', '__pycache__', '.venv'])
const DB_CLIENTS = new Set(['psql', 'mysql', 'mariadb', 'sqlite3', 'mongosh', 'sqlcmd', 'clickhouse-client', 'cockroach', 'supabase'])
const ENV_DUMP = 'печать переменных окружения покажет ключи. Проверяй наличие переменной без вывода значения.'

export function isSecretPath(path: string): boolean {
  const name = basename(path)
  if (/^\.env(?:\.[\w.-]+)?$/.test(name) && !/\.(?:example|sample|template|dist)$/.test(name)) return true
  if (/\.(?:key|pem)$/.test(name) || /^id_(?:rsa|ed25519|ecdsa|dsa)$/.test(name) || name === 'gbrain.env') return true
  return /(?:^|\/)\.?secrets\//.test(path) || path.startsWith('~/.secrets')
}

// True when a glob such as `.env*` or `.e?v` can match a .env file (a glob that does not start
// with a dot never matches a dotfile in the shell).
function globHitsEnv(arg: string): boolean {
  if (!/[*?[]/.test(arg)) return false
  const name = basename(arg)
  if (!name.startsWith('.')) return false
  const pattern = new RegExp(`^${name.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')}$`)
  return ['.env', '.env.local', '.env.production'].some(candidate => pattern.test(candidate))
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

function stamp(view: SafetyView): string {
  return new Date(view.now?.() ?? Date.now()).toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-')
}

// A target word as an absolute path. A glob stands for the directory its literal prefix names
// (`glob: true`); a variable cannot be resolved (undefined).
function targetOf(word: Word, cwd: string, home: string): { path: string; glob: boolean } | undefined {
  if (word.variable) return
  const expanded = resolveDir(word.text, cwd, home)
  const wild = expanded.search(/[*?[]/)
  if (wild < 0) return { path: normalizePath(expanded), glob: false }
  const prefix = expanded.slice(0, wild)
  return { path: normalizePath(prefix.slice(0, prefix.lastIndexOf('/') + 1) || '/'), glob: true }
}

const under = (path: string, root: string) => path.startsWith(`${root.replace(/\/$/, '')}/`)

function tmpRoots(view: SafetyView): string[] {
  const home = view.home ? normalizePath(view.home) : undefined
  return [...(view.tmpDirs ?? []), '/tmp', '/var/tmp', ...(home ? [`${home}/.cache`, `${home}/.trash`] : [])].filter(Boolean).map(normalizePath)
}

// The root, the home directory or one of its parents, the working directory or one of its
// parents, a top-level or system directory: never deleted, backup or not.
// `contents`: only what is inside `path` goes (a glob, find), so the working directory itself stays.
function catastrophic(path: string, view: SafetyView, cwd: string, contents: boolean): boolean {
  if (path === '/' || /^\/[^/]+$/.test(path) || /^\/home\/[^/]+$/.test(path)) return true
  const home = view.home ? normalizePath(view.home) : undefined
  if (home && (path === home || under(home, path))) return true
  const dir = normalizePath(cwd)
  if (!contents && (dir === path || under(dir, path))) return true
  if (tmpRoots(view).some(root => under(path, root))) return false
  return SYSTEM.some(prefix => prefix !== '/home' && (path === prefix || under(path, prefix)))
}

function scratch(path: string, view: SafetyView): boolean {
  if (tmpRoots(view).some(root => under(path, root))) return true
  return path.split('/').some(segment => SCRATCH_DIRS.has(segment))
}

// The path or one of its parents has a fresh backup receipt.
function backedUp(path: string, view: SafetyView): boolean {
  if (!view.backedUp) return false
  for (let current = path; ; current = current.slice(0, current.lastIndexOf('/')) || '/') {
    if (view.backedUp(current)) return true
    if (current === '/') return false
  }
}

function backupHint(path: string, view: SafetyView): string {
  const time = stamp(view)
  const name = basename(path) || 'root'
  return `удаление без бэкапа запрещено (${path}). Сначала бэкап: tar czf ~/backups/${name}-${time}.tgz ${path}, потом повтори. `
    + `Или перенеси в корзину: mkdir -p ~/.trash/${time} && mv ${path} ~/.trash/${time}/`
}

// The deny reason for deleting `words` (relative to `cwd`), or undefined when every target is
// scratch, git-ignored or backed up.
function deletionReason(words: Word[], cwd: string, view: SafetyView): string | undefined {
  const home = view.home ?? ''
  for (const word of words) {
    const target = targetOf(word, cwd, home)
    if (!target) return `путь удаления из переменной (${word.text}) не проверить на бэкап. Укажи конкретный путь.`
    if (catastrophic(target.path, view, cwd, target.glob)) {
      return `удаление корня, домашней папки, рабочей папки или системного каталога (${target.path}). Укажи конкретный вложенный путь.`
    }
    const probe = target.glob ? `${target.path}/x` : target.path
    if (scratch(probe, view) || backedUp(target.path, view)) continue
    if (!target.glob && view.ignored?.(target.path) === true) continue
    return backupHint(target.path, view)
  }
  return
}

// Positional arguments after `skip` value-taking options; everything after `--` is positional.
function operands(words: Word[], valueOptions: ReadonlySet<string> = new Set()): Word[] {
  const out: Word[] = []
  let literal = false
  for (let i = 0; i < words.length; i++) {
    const text = words[i]?.text ?? ''
    if (!literal && text === '--') { literal = true; continue }
    if (!literal && text.startsWith('-') && text !== '-') { if (valueOptions.has(text)) i++; continue }
    const word = words[i]
    if (word) out.push(word)
  }
  return out
}

function findReason(words: Word[], cwd: string, view: SafetyView): string | undefined {
  const args = words.map(word => word.text)
  const exec = args.findIndex(arg => ['-exec', '-execdir', '-ok', '-okdir'].includes(arg))
  const deletes = args.includes('-delete') || (exec >= 0 && ['rm', 'rmdir', 'unlink', 'shred'].includes(basename(args[exec + 1] ?? '')))
  if (!deletes) return
  const end = args.findIndex((arg, index) => index > 0 && /^[-(!]/.test(arg))
  // find deletes what is inside its start directories: read each as `<dir>/*`.
  const starts = words.slice(1, end < 0 ? undefined : end)
  const contents = (starts.length ? starts : [{ text: '.', variable: false, tilde: false }])
    .map(word => ({ ...word, text: `${word.text.replace(/\/+$/, '')}/*` }))
  return deletionReason(contents, cwd, view)
}

function repoBackupReason(dir: string, view: SafetyView, what: string): string {
  const top = view.toplevelOf?.(dir) ?? dir
  return `${what} в ${top} без бэкапа стирает работу. Сначала бэкап: git stash push -u -m backup-${stamp(view)} `
    + `(или tar czf ~/backups/${basename(top)}-${stamp(view)}.tgz ${top}), потом повтори.`
}

function repoBacked(dir: string, view: SafetyView): boolean {
  return backedUp(normalizePath(view.toplevelOf?.(dir) ?? dir), view)
}

// Global git options that take a separate value.
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env', '--super-prefix'])

export function gitArgs(args: string[], cwd: string, home: string): { sub: string | undefined; rest: string[]; dir: string; options: string[] } {
  let i = 1
  let dir = cwd
  const options: string[] = []
  while (i < args.length && (args[i] ?? '').startsWith('-')) {
    const option = args[i] ?? ''
    if (option === '-C') { dir = resolveDir(args[i + 1] ?? '.', dir, home); i += 2; continue }
    if (GIT_VALUE_OPTIONS.has(option) && option !== '--exec-path') { options.push(option, args[i + 1] ?? ''); i += 2; continue }
    options.push(option)
    i++
  }
  return { sub: args[i], rest: args.slice(i + 1), dir, options }
}

function gitReason(args: string[], cwd: string, view: SafetyView): string | undefined {
  const { sub, rest, dir, options } = gitArgs(args, cwd, view.home ?? '')
  if (options.some((option, index) => /^(?:alias\.|--config-env=alias\.)/i.test(option) && (options[index - 1] === '-c' || option.startsWith('--config-env')))
    || options.some((option, index) => option === '--config-env' && /^alias\./i.test(options[index + 1] ?? ''))) {
    return 'git -c alias.* подменяет команду git. Вызови нужную команду git напрямую.'
  }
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
  // Commands that throw away uncommitted work: only with a clean tree or a backup.
  const discards = (sub === 'reset' && rest.includes('--hard'))
    || (sub === 'checkout' && (rest.includes('--') || rest.includes('.')) && !rest.some(arg => /^-[bB]$/.test(arg)))
    || (sub === 'restore' && !(rest.includes('--staged') && !rest.includes('--worktree') && !rest.includes('-W')))
  if (discards && view.dirty?.(dir) !== false && !repoBacked(dir, view)) return repoBackupReason(dir, view, `git ${sub}`)
  if (sub === 'clean' && (flags(rest).has('f') || flags(rest).has('--force')) && !repoBacked(dir, view)) {
    return repoBackupReason(dir, view, 'git clean')
  }
  if (sub === 'branch') {
    const set = flags(rest)
    if ((set.has('D') || ((set.has('d') || set.has('--delete')) && (set.has('f') || set.has('--force')))) && !repoBacked(dir, view)) {
      const name = operands(rest.map(text => ({ text, variable: false, tilde: false })))[0]?.text ?? '<ветка>'
      return `удаление ветки без бэкапа. Сначала бэкап: git branch backup/${name}-${stamp(view)} ${name}, потом повтори.`
    }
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

// DROP/TRUNCATE anywhere, or a DELETE whose statement has no WHERE.
function destructiveSql(sql: string): boolean {
  if (/\b(?:drop\s+(?:table|database|schema)|truncate)\b/i.test(sql)) return true
  for (const match of sql.matchAll(/\bdelete\s+from\b/gi)) {
    const statement = sql.slice(match.index ?? 0).split(';')[0] ?? ''
    if (!/\bwhere\b/i.test(statement)) return true
  }
  return false
}

const dropSql = (sql: string) => /\b(?:drop\s+(?:table|database|schema)|truncate)\b/i.test(sql)

interface DbCall { hosts: string[]; viaVariable: boolean; database: string | undefined; sql: string; files: Word[] }

function dbCall(command: SimpleCommand, args: string[], words: Word[], line: string): DbCall {
  const hosts: string[] = []
  let database: string | undefined
  const files: Word[] = [...command.reads]
  const sql: string[] = []
  const name = basename(args[0] ?? '')
  for (const assignment of command.argv.slice(0, command.argv.length - args.length)) {
    const match = /^(?:PGHOST|MYSQL_HOST)=(.*)$/.exec(assignment)
    if (match) hosts.push(match[1] ?? '')
    const db = /^PGDATABASE=(.*)$/.exec(assignment)
    if (db) database = db[1]
  }
  const positional: string[] = []
  for (let i = 1; i < args.length; i++) {
    const arg = args[i] ?? ''
    const next = args[i + 1] ?? ''
    if (arg === '-h' || arg === '--host') { hosts.push(next); i++; continue }
    if (/^-h./.test(arg)) { hosts.push(arg.slice(2)); continue }
    if (arg.startsWith('--host=')) { hosts.push(arg.slice(7)); continue }
    if (arg === '-d' || arg === '--dbname' || (arg === '-D' && name !== 'psql') || arg === '--database') { database = next; i++; continue }
    if (/^--(?:dbname|database)=/.test(arg)) { database = arg.slice(arg.indexOf('=') + 1); continue }
    if (arg === '-c' || arg === '--command' || arg === '-e' || arg === '--execute' || arg === '--eval') { sql.push(next); i++; continue }
    if (arg === '-f' || arg === '--file') { const word = words[i + 1]; if (word) files.push(word); i++; continue }
    if (/^--file=/.test(arg)) { files.push({ text: arg.slice(7), variable: words[i]?.variable ?? false, tilde: false }); continue }
    if (/^-[UpPW]$|^--(?:user|port|username)$/.test(arg)) { i++; continue }
    if (arg.startsWith('-')) continue
    positional.push(arg)
    for (const match of arg.matchAll(/\bhost\s*=\s*([^\s'"]+)/g)) hosts.push(match[1] ?? '')
    const conninfoDb = /\bdbname\s*=\s*([^\s'"]+)/.exec(arg)
    if (conninfoDb) database = conninfoDb[1]
    const url = /^(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis):\/\/(?:[^\s'"@/]*@)?([^\s'"/:?]*)(?::\d+)?(?:\/([^\s'"?]+))?/i.exec(arg)
    if (url) { hosts.push(url[1] ?? ''); if (url[2]) database = url[2] }
  }
  // sqlite3 DB SQL: the database is a file; psql/mysql: the first plain word names the database.
  if (name === 'sqlite3') { database = positional[0] ? `file:${positional[0]}` : undefined; sql.push(...positional.slice(1)) }
  else if (!database && positional[0] && !/[=:]/.test(positional[0])) database = positional[0]
  // A heredoc body is the client's stdin: its SQL is part of the call.
  if (/<<-?\s*['"]?\w/.test(line)) sql.push(line)
  const viaVariable = words.slice(1).some(word => word.variable) || name === 'supabase'
  return { hosts, viaVariable, database, sql: sql.join('\n'), files }
}

function sqlReason(command: SimpleCommand, args: string[], words: Word[], line: string, view: SafetyView): string | undefined {
  const name = basename(args[0] ?? '')
  if (!DB_CLIENTS.has(name) || (name === 'supabase' && args[1] !== 'db')) return
  const call = dbCall(command, args, words, line)
  const remote = call.viaVariable || call.hosts.some(host => !LOCAL_HOSTS.has(host.toLowerCase()) && !host.startsWith('/'))
  let sql = call.sql
  for (const file of call.files) {
    const path = file.variable ? undefined : normalizePath(resolveDir(file.text, command.cwd, view.home ?? ''))
    const content = path ? view.readFile?.(path) : undefined
    if (content === undefined) {
      if (remote) return `SQL из файла или stdin (${file.text}) для нелокальной базы нельзя проверить. Покажи SQL владельцу или выполни его по частям через -c.`
      continue
    }
    sql += `\n${content}`
  }
  if (remote && destructiveSql(sql)) {
    return 'DROP/TRUNCATE или DELETE без WHERE против нелокальной базы данных. Такие операции делает только владелец.'
  }
  if (remote || !dropSql(sql)) return
  if (name === 'sqlite3' && call.database) {
    const file = call.database.slice(5)
    return deletionReason([{ text: file, variable: false, tilde: file.startsWith('~') }], command.cwd, view)
  }
  if (call.database && view.backedUp?.(`db:${call.database}`)) return
  const db = call.database ?? '<база>'
  return `DROP/TRUNCATE без бэкапа базы${call.database ? ` ${db}` : ' (укажи базу через -d)'}. Сначала бэкап: pg_dump -f ~/backups/${db}-${stamp(view)}.sql ${db} `
    + `(MySQL: mysqldump ${db} > ~/backups/${db}-${stamp(view)}.sql), потом повтори.`
}

function secretReadReason(args: string[], command: SimpleCommand): string | undefined {
  const name = basename(args[0] ?? '')
  if (name === 'printenv' && (args.length === 1 || args.slice(1).some(arg => /TOKEN|KEY|SECRET|PASS|BEARER/i.test(arg)))) return ENV_DUMP
  if ((name === 'export' && (args.length === 1 || args.includes('-p'))) || (name === 'declare' && args.length <= 2 && args.slice(1).every(arg => /^-[px]+$/.test(arg)))
    || (name === 'set' && args.length === 1)) return ENV_DUMP
  if (command.stdoutToFile) return
  const fromStdin = command.reads.find(word => isSecretPath(word.text) || globHitsEnv(word.text))
  if (fromStdin) return `вывод секретного файла (${basename(fromStdin.text)}) в ответ. Не печатай .env, *.key, *.pem и ~/.secrets.`
  if (!READERS.has(name)) return
  if (/grep$/.test(name) || name === 'rg') {
    const set = flags(args.slice(1))
    if (set.has('q') || set.has('l') || set.has('L') || set.has('c') || set.has('--quiet')) return
  }
  const secret = args.slice(1).find(arg => !arg.startsWith('-') && (isSecretPath(arg) || globHitsEnv(arg)))
  if (!secret) return
  return `вывод секретного файла (${basename(secret)}) в ответ. Не печатай .env, *.key, *.pem и ~/.secrets: проверяй наличие ключа без вывода значения.`
}

function decodes(argv: readonly string[] | undefined): boolean {
  if (!argv?.length) return false
  const name = basename(argv[0] ?? '')
  const rest = argv.slice(1)
  if (['base64', 'base32', 'basenc'].includes(name)) return rest.some(arg => /^-[a-zA-Z]*[dD]|^--decode$/.test(arg))
  if (name === 'xxd') return rest.some(arg => /^-[a-z]*r/.test(arg))
  if (name === 'openssl') return rest.some(arg => arg === 'base64' || arg === 'enc') && rest.includes('-d')
  return name === 'uudecode'
}

// The program behind sudo/doas, or the program itself.
const shellName = (args: string[]) => basename((ESCALATION.has(basename(args[0] ?? '')) ? program(args.slice(1))[0] : args[0]) ?? '')

function deletionCommandReason(command: SimpleCommand, args: string[], words: Word[], view: SafetyView): string | undefined {
  const name = basename(args[0] ?? '')
  const cwd = command.cwd
  if (name === 'rm' || name === 'rmdir' || name === 'unlink' || name === 'shred' || name === 'truncate') {
    // Under xargs the targets come from stdin and the guard cannot see them.
    if (viaXargs(command.argv)) return 'удаление файлов из списка через xargs не проверить на бэкап. Удаляй конкретные пути.'
    const values = name === 'shred' ? new Set(['-n', '-s', '--iterations', '--size']) : name === 'truncate' ? new Set(['-s', '-r', '--size', '--reference']) : undefined
    const targets = operands(words.slice(1), values)
    return targets.length ? deletionReason(targets, cwd, view) : undefined
  }
  if (name === 'find') return findReason(words, cwd, view)
  return
}

function truncationReason(command: SimpleCommand, view: SafetyView): string | undefined {
  for (const write of command.writes) {
    if (write.append || /^\/dev\//.test(write.word.text)) continue
    const target = targetOf(write.word, command.cwd, view.home ?? '')
    if (!target) return `запись в файл из переменной (${write.word.text}) может стереть его. Укажи конкретный путь.`
    if (target.glob || scratch(target.path, view) || backedUp(target.path, view)) continue
    if (view.exists && !view.exists(target.path)) continue
    if (view.ignored?.(target.path) === true) continue
    return `перезапись существующего файла через > стирает его содержимое: ${backupHint(target.path, view)}`
  }
  return
}

export const PLAIN_HINT = 'write it as plain commands, one per line'

export function unparsedHint(why: string, mention: string): string {
  return `команду нельзя разобрать (${why}), а в ней есть ${mention}. Напиши её простыми командами, по одной в строке `
    + `(${PLAIN_HINT}): без if/for/(...)/{...}/$(...)/bash -c/&.`
}

// The Russian reason to block `line`, or undefined when the command is allowed.
export function dangerReason(line: string, view: SafetyView): string | undefined {
  let decoded = false
  let fetched = false
  let sourcedSecret = false
  const reading = readCommand(line, view.cwd, view.home ?? '')
  if (reading.unparsed) {
    // Not plain commands: nothing about it can be proven, so only the mention rule decides.
    const mention = guardedMention(line)
    return mention ? PREFIX + unparsedHint(reading.unparsed, mention) : undefined
  }
  for (const command of reading.commands) {
    const args = program(command.argv)
    const words = command.words.slice(command.argv.length - args.length)
    const wrappers = command.argv.slice(0, command.argv.length - args.length).map(basename)
    const name = basename(args[0] ?? '')
    const piped = command.joinedBy === '|' || command.joinedBy === '|&'
    if (!piped) { decoded = false; fetched = false }
    let reason: string | undefined
    if (args.length === 0 && wrappers.includes('env')) reason = ENV_DUMP
    else if (wrappers.includes('env') && command.argv.some(arg => /^-[a-zA-Z]*S|^--split-string/.test(arg))) {
      reason = 'env -S собирает команду из строки, её нельзя проверить. Запусти команду напрямую.'
    } else if (wrappers.includes('busybox') && BUSYBOX_DENY.has(name)) reason = `busybox ${name} обходит защиту. Запусти нужную программу напрямую.`
    else if (ESCALATION.has(name)) reason = `${name}: повышение прав. Агент работает без прав администратора; попроси владельца.`
    else if (name === 'eval') reason = 'eval выполняет собранную строку, её нельзя проверить. Запусти команду напрямую.'
    else if (name === 'git') reason = gitReason(args, command.cwd, view)
    else if (name === 'git-filter-repo') reason = 'переписывание истории git. Это делает только владелец.'
    else if (name === 'gh') reason = ghReason(args)
    else if ((name === 'source' || name === '.') && args.slice(1).some(arg => isSecretPath(arg))) sourcedSecret = true
    else if (sourcedSecret && ['echo', 'printf', 'printenv', 'env', 'set', 'export', 'declare', 'cat'].includes(name)) {
      reason = 'вывод переменных после source .env покажет ключи. Используй переменные, не печатая их.'
    }
    if (!reason && SHELLS.has(shellName(args)) && piped && (decoded || fetched || FETCHERS.has(command.pipedFrom ?? ''))) {
      reason = decoded || !fetched && !FETCHERS.has(command.pipedFrom ?? '')
        ? 'запуск раскодированного скрипта (base64/xxd | sh) нельзя проверить. Раскодируй в файл, прочитай его и только потом запускай.'
        : 'запуск скачанного скрипта (curl | sh). Скачай файл, прочитай его и только потом запускай.'
    }
    if (!reason && SHELLS.has(shellName(args))) {
      const shellArgs = ESCALATION.has(name) ? program(args.slice(1)) : args
      const shellWords = words.slice(words.length - shellArgs.length)
      const flag = shellArgs.findIndex(arg => /^-[a-z]*c[a-z]*$/.test(arg))
      if (flag >= 0 && shellWords[flag + 1]?.variable) reason = 'bash -c со скриптом из переменной нельзя проверить. Запусти команду напрямую.'
      else if (shellWords.some(word => /^(?:<\(|\$\()\s*(?:curl|wget)\b/.test(word.text))) {
        reason = 'запуск скачанного скрипта без проверки. Скачай файл, прочитай его и только потом запускай.'
      }
    }
    reason ??= sqlReason(command, args, words, line, view) ?? deletionCommandReason(command, args, words, view)
      ?? secretReadReason(args, command) ?? truncationReason(command, view)
    if (reason) return PREFIX + reason
    if (decodes(command.argv.slice(command.argv.length - args.length))) decoded = true
    if (FETCHERS.has(name)) fetched = true
  }
  return
}
