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
  raw: string
}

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

// Commands hidden inside $(...), `...` and <(...) of a line.
function nestedScripts(line: string): string[] {
  const found: string[] = []
  for (let i = 0; i < line.length; i++) {
    if ((line[i] === '$' || line[i] === '<') && line[i + 1] === '(') {
      const end = matchParen(line, i + 1)
      found.push(line.slice(i + 2, end))
      i = end
    }
  }
  for (const match of line.matchAll(/`([^`]*)`/g)) found.push(match[1] ?? '')
  return found
}

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh'])

export function basename(program: string): string {
  return program.slice(program.lastIndexOf('/') + 1)
}

// The argv with leading VAR=value assignments removed.
export function program(argv: readonly string[]): string[] {
  let i = 0
  while (i < argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[i] ?? '')) i++
  return argv.slice(i)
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

export function parseCommand(input: string, cwd: string, depth = 0): SimpleCommand[] {
  const line = stripHeredocs(input)
  const commands: SimpleCommand[] = []
  let words: Word[] = []
  let raws: string[] = []
  let joinedBy = ''
  let stdoutToFile = false
  let pendingRedirect = ''
  let dir = cwd
  let previousProgram: string | undefined
  const flush = (next: string) => {
    if (words.length) {
      const argv = words.map(word => word.text)
      const command: SimpleCommand = {
        words, argv, joinedBy, cwd: dir, stdoutToFile, raw: raws.join(' '),
        pipedFrom: joinedBy === '|' || joinedBy === '|&' ? previousProgram : undefined,
      }
      commands.push(command)
      const [name, target] = program(argv)
      if (name === 'cd' && target) dir = target.startsWith('/') ? target : `${dir.replace(/\/$/, '')}/${target}`
      previousProgram = name ? basename(name) : undefined
      // bash -c "script": read the script as commands of their own.
      const args = program(argv)
      if (depth < 3 && SHELLS.has(basename(args[0] ?? ''))) {
        const flag = args.findIndex(arg => /^-[a-z]*c[a-z]*$/.test(arg))
        const script = flag >= 0 ? args[flag + 1] : undefined
        if (script) commands.push(...parseCommand(script, dir, depth + 1))
      }
    }
    words = []; raws = []; joinedBy = next; stdoutToFile = false; pendingRedirect = ''
  }
  for (const token of lex(line)) {
    if (token.kind === 'op') { flush(token.op); continue }
    if (token.kind === 'redirect') { pendingRedirect = token.op; continue }
    if (pendingRedirect) {
      const target = token.word.text
      const toStdout = /^(?:1?>>?|&>>?)$/.test(pendingRedirect)
      if (toStdout && !['/dev/stdout', '/dev/stderr', '/dev/tty'].includes(target)) stdoutToFile = true
      pendingRedirect = ''
      continue
    }
    words.push(token.word); raws.push(token.raw)
  }
  flush('')
  if (depth < 3) for (const script of nestedScripts(line)) commands.push(...parseCommand(script, cwd, depth + 1))
  return commands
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
