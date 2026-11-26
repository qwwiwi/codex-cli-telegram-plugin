// A small shell-command reader for the guards. It is not a full shell parser: it splits a command
// line into simple commands on unquoted ; && || | & and newlines, keeps track of `cd DIR`, strips
// redirections, unwraps `bash -c "..."` and reads $(...) / backticks as extra commands. Unknown
// shapes stay as plain words, so a guard sees at least the literal text.

export interface Word {
  text: string
  // True when the word expands a variable ($X, ${X}) outside single quotes.
  variable: boolean
  // True when an unquoted leading ~ will expand to the home directory.
  tilde: boolean
}

export interface SimpleCommand {
  words: Word[]
  argv: string[]
  // The operator that joined this command to the previous one ('' for the first).
  joinedBy: string
  // The directory the command runs in, after any earlier `cd` in the same line.
  cwd: string
  // True when stdout goes to a file (> file, >> file, &> file), not to the terminal.
  stdoutToFile: boolean
  // The program of the previous command when this one reads it through a pipe.
  pipedFrom: string | undefined
  // The argv of the previous command when this one reads it through a pipe.
  pipedFromArgv: string[] | undefined
  // Files the command writes through `>` (append false) or `>>` (append true).
  writes: Array<{ word: Word; append: boolean }>
  // Files the command reads through `<`.
  reads: Word[]
  // True for a placeholder that stands for a script nested deeper than the reader follows.
  tooDeep?: boolean
  raw: string
}

// How deep the reader follows `bash -c '...'`, $(...) and backticks inside each other.
export const MAX_DEPTH = 3

interface Token { kind: 'word'; word: Word; raw: string }
interface Operator { kind: 'op'; op: string }

const OPERATORS = ['&&', '||', ';;', '|&', ';', '|', '&', '\n']

function lex(line: string): Array<Token | Operator | { kind: 'redirect'; op: string }> {
  const out: Array<Token | Operator | { kind: 'redirect'; op: string }> = []
  let i = 0
  while (i < line.length) {
    const ch = line[i] ?? ''
    if (ch === ' ' || ch === '\t' || ch === '\r') { i++; continue }
    if (ch === '#' ) { while (i < line.length && line[i] !== '\n') i++; continue }
    const op = OPERATORS.find(candidate => line.startsWith(candidate, i))
    if (op && !(op === '&' && line[i + 1] === '>')) { out.push({ kind: 'op', op }); i += op.length; continue }
    const redirect = /^(?:\d*>>?|&>>?|\d*<(?!\()|\d*>&\d*-?)/.exec(line.slice(i))
    if (redirect && !line.startsWith('<(', i)) {
      out.push({ kind: 'redirect', op: redirect[0] }); i += redirect[0].length; continue
    }
    let text = ''
    let variable = false
    const start = i
    const tilde = ch === '~'
    while (i < line.length) {
      const c = line[i] ?? ''
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n') break
      if (OPERATORS.some(candidate => candidate !== '\n' && line.startsWith(candidate, i))) break
      if ((c === '>' || c === '<') && !line.startsWith('<(', i)) break
      if (c === '\\') { text += line[i + 1] ?? ''; i += 2; continue }
      if (c === "'") {
        const end = line.indexOf("'", i + 1)
        const stop = end < 0 ? line.length : end
        text += line.slice(i + 1, stop); i = stop + 1; continue
      }
      if (c === '"') {
        i++
        while (i < line.length && line[i] !== '"') {
          if (line[i] === '\\' && i + 1 < line.length) { text += line[i + 1]; i += 2; continue }
          if (line[i] === '$') variable = true
          text += line[i]; i++
        }
        i++; continue
      }
      if (c === '$' && line[i + 1] === '(') {
        const end = matchParen(line, i + 1)
        text += line.slice(i, end + 1); variable = true; i = end + 1; continue
      }
      if (c === '<' && line[i + 1] === '(') {
        const end = matchParen(line, i + 1)
        text += line.slice(i, end + 1); i = end + 1; continue
      }
      if (c === '$') variable = true
      text += c; i++
    }
    out.push({ kind: 'word', word: { text, variable, tilde }, raw: line.slice(start, i) })
  }
  return out
}

function matchParen(line: string, open: number): number {
  let depth = 0
  for (let i = open; i < line.length; i++) {
    if (line[i] === '(') depth++
    else if (line[i] === ')') { depth--; if (depth === 0) return i }
  }
  return line.length - 1
}

// Commands hidden inside $(...), `...` and <(...) of a line. Single-quoted text and escaped
// characters are data, so backticks in a quoted commit message are not commands.
function nestedScripts(line: string): string[] {
  const found: string[] = []
  let single = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (c === '\\' && !single) { i++; continue }
    if (c === "'") { single = !single; continue }
    if (single) continue
    if ((c === '$' || c === '<') && line[i + 1] === '(') {
      const end = matchParen(line, i + 1)
      found.push(line.slice(i + 2, end))
      i = end
    } else if (c === '`') {
      const end = line.indexOf('`', i + 1)
      if (end < 0) break
      found.push(line.slice(i + 1, end))
      i = end
    }
  }
  return found
}

// A directory argument with ~ and $HOME expanded, made absolute against `base`.
export function resolveDir(target: string, base: string, home: string): string {
  let dir = target
  if (home) dir = dir.replace(/^~(?=\/|$)/, home).replace(/^\$\{?HOME\}?(?=\/|$)/, home)
  return dir.startsWith('/') ? dir : `${base.replace(/\/$/, '')}/${dir}`
}

export const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish'])

export function basename(program: string): string {
  return program.slice(program.lastIndexOf('/') + 1)
}

// Programs that run the rest of their arguments as a command, and their options that take a value.
// busybox runs its first argument as an applet, so the guards see the applet as the program.
const WRAPPERS = new Set(['env', 'command', 'exec', 'builtin', 'nohup', 'time', 'nice', 'ionice', 'timeout', 'stdbuf', 'xargs', 'setsid', 'busybox'])
const VALUE_OPTIONS = new Set(['-n', '-s', '-k', '-u', '-c', '-C', '-I', '-P', '-d', '-L', '-a', '-E', '-i', '-o', '-e'])

// The argv with leading VAR=value assignments and wrapper programs (env, timeout 10, nohup,
// nice -n 5, xargs ...) removed: the program that actually runs comes first.
export function program(argv: readonly string[]): string[] {
  let i = 0
  for (;;) {
    while (i < argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[i] ?? '')) i++
    const name = basename(argv[i] ?? '')
    if (!WRAPPERS.has(name)) break
    // `command -v sudo` only looks the program up.
    if (name === 'command' && /^-[vV]$/.test(argv[i + 1] ?? '')) break
    i++
    while (i < argv.length && (argv[i] ?? '').startsWith('-') && argv[i] !== '--') {
      const option = argv[i] ?? ''
      const takesValue = name === 'env' ? option === '-u' || option === '-C'
        : name === 'xargs' ? ['-I', '-P', '-n', '-d', '-L', '-a', '-E', '-s'].includes(option)
          : VALUE_OPTIONS.has(option)
      i += takesValue ? 2 : 1
    }
    if (argv[i] === '--') i++
    if (name === 'timeout' && /^\d/.test(argv[i] ?? '')) i++
  }
  return argv.slice(i)
}

// True when a wrapper such as xargs feeds the program arguments that the command line does not show.
export function viaXargs(argv: readonly string[]): boolean {
  const rest = program(argv)
  return argv.slice(0, argv.length - rest.length).some(word => basename(word) === 'xargs')
}

// Drops heredoc bodies (`cmd <<'EOF' ... EOF`): they are data for the command, not commands, unless
// the command is itself a shell (`bash <<EOF`), whose body runs and stays visible to the guards.
export function stripHeredocs(line: string): string {
  const lines = line.split('\n')
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const current = lines[i] ?? ''
    out.push(current)
    const match = /<<-?\s*(['"]?)([A-Za-z_][\w-]*)\1/.exec(current)
    if (!match || match[0].startsWith('<<<')) continue
    const before = current.slice(0, match.index).trim().split(/\s+/)
    if (before.some(word => SHELLS.has(basename(word)))) continue
    const end = lines.findIndex((candidate, index) => index > i && candidate.replace(/^\t+/, '') === match[2])
    if (end < 0) break
    i = end
  }
  return out.join('\n')
}

export function parseCommand(input: string, cwd: string, home = '', depth = 0): SimpleCommand[] {
  const line = stripHeredocs(input)
  const commands: SimpleCommand[] = []
  let words: Word[] = []
  let raws: string[] = []
  let joinedBy = ''
  let stdoutToFile = false
  let pendingRedirect = ''
  let dir = cwd
  let previousArgv: string[] | undefined
  let writes: SimpleCommand['writes'] = []
  let reads: Word[] = []
  const tooDeep = (raw: string): SimpleCommand => ({
    words: [], argv: [], joinedBy: '', cwd: dir, stdoutToFile: false, pipedFrom: undefined, pipedFromArgv: undefined,
    writes: [], reads: [], tooDeep: true, raw,
  })
  const flush = (next: string) => {
    if (words.length) {
      const argv = words.map(word => word.text)
      const piped = joinedBy === '|' || joinedBy === '|&'
      const command: SimpleCommand = {
        words, argv, joinedBy, cwd: dir, stdoutToFile, raw: raws.join(' '), writes, reads,
        pipedFrom: piped && previousArgv?.[0] ? basename(previousArgv[0]) : undefined,
        pipedFromArgv: piped ? previousArgv : undefined,
      }
      commands.push(command)
      const [name, target] = program(argv)
      if (name === 'cd' && target) dir = resolveDir(target, dir, home)
      previousArgv = program(argv)
      // bash -c "script": read the script as commands of their own.
      const args = program(argv)
      if (SHELLS.has(basename(args[0] ?? ''))) {
        const flag = args.findIndex(arg => /^-[a-z]*c[a-z]*$/.test(arg))
        const script = flag >= 0 ? args[flag + 1] : undefined
        if (script) commands.push(...(depth < MAX_DEPTH ? parseCommand(script, dir, home, depth + 1) : [tooDeep(script)]))
      }
    }
    words = []; raws = []; joinedBy = next; stdoutToFile = false; pendingRedirect = ''; writes = []; reads = []
  }
  for (const token of lex(line)) {
    if (token.kind === 'op') { flush(token.op); continue }
    // `2>&1`, `>&2`: a descriptor copy, not a file.
    if (token.kind === 'redirect') { pendingRedirect = /&\d*-?$/.test(token.op) && /\d|-$/.test(token.op.slice(token.op.indexOf('&'))) ? '' : token.op; continue }
    if (pendingRedirect) {
      const target = token.word.text
      const toStdout = /^(?:1?>>?|&>>?)$/.test(pendingRedirect)
      if (toStdout && !['/dev/stdout', '/dev/stderr', '/dev/tty'].includes(target)) stdoutToFile = true
      if (pendingRedirect.includes('<')) reads.push(token.word)
      else writes.push({ word: token.word, append: pendingRedirect.endsWith('>>') })
      pendingRedirect = ''
      continue
    }
    words.push(token.word); raws.push(token.raw)
  }
  flush('')
  for (const script of nestedScripts(line)) commands.push(...(depth < MAX_DEPTH ? parseCommand(script, cwd, home, depth + 1) : [tooDeep(script)]))
  return commands
}

// An absolute path with `.` and `..` segments resolved and no trailing slash ('/' stays '/').
export function normalizePath(path: string): string {
  const parts: string[] = []
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return `/${parts.join('/')}`
}

// The shell text of a tool call, or undefined for a tool that runs no shell command.
export function commandOf(toolName: unknown, toolInput: unknown): string | undefined {
  if (typeof toolName !== 'string' || toolInput === null || typeof toolInput !== 'object') return
  const input = toolInput as Record<string, unknown>
  const value = input.command ?? input.cmd ?? (toolName === 'write_stdin' ? input.chars : undefined)
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.every(part => typeof part === 'string')) {
    const parts = value as string[]
    const flag = parts.findIndex(part => /^-[a-z]*c[a-z]*$/.test(part))
    if (SHELLS.has(basename(parts[0] ?? '')) && flag >= 0 && parts[flag + 1]) return parts[flag + 1]
    return parts.map(part => /[\s'"]/.test(part) ? `'${part.replace(/'/g, `'\\''`)}'` : part).join(' ')
  }
  return
}

export const SHELL_TOOLS = new Set(['Bash', 'shell', 'local_shell', 'shell_command', 'exec_command', 'unified_exec', 'write_stdin'])
