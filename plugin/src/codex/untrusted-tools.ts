// What an untrusted turn may call (R4-2): a forward, an agent webhook or the subagent wake runs read-only
// without network (session.ts turnPermissions), but the Codex sandbox does not hold back MCP servers and
// other tools that run outside it. The permission hook (scripts/codex-permission-hook.ts) therefore lets
// such a turn only read and search files, and read its subagents' answers; everything else is refused.

import { object } from './rpc.js'

// File reading tools with no side effect (names Codex or a compatible host may report).
const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS'])
// The collaboration tools that only read: a finished subagent's answer is in the mailbox, wait_agent and
// list_agents read it. A namespaced name is the namespace joined to the tool (Codex 0.172.0 flat_tool_name).
const READ_AGENT_TOOL = /^(?:(?:collaboration|multi_agent_v1)(?:__|[._:])?)?(?:wait_agent|list_agents)$/
// Shell tool names that carry one command line in tool_input.command.
const SHELL_TOOLS = new Set(['Bash', 'shell', 'shell_command', 'exec_command', 'local_shell'])
const RG_SHORT = /^-[nilcwvsSFxHhoLuABCegmtTNIU0-9]+$/
const RG_LONG = new RegExp('^--(?:line-number|ignore-case|files-with-matches|files-without-match|count|word-regexp|' +
  'invert-match|case-sensitive|smart-case|fixed-strings|line-regexp|hidden|no-ignore|files|no-heading|heading|' +
  'with-filename|no-filename|only-matching|follow|multiline|json|vimgrep|column|' +
  '(?:glob|iglob|type|type-not|max-count|context|after-context|before-context|max-depth|regexp|max-filesize)(?:=.*)?)$')
// Commands that only read or search files, each with the options that would make it run or write something.
const READ_COMMANDS = new Map<string, (option: string) => boolean>([
  ['cat', () => true],
  ['head', () => true],
  ['tail', () => true],
  ['ls', () => true],
  ['wc', () => true],
  ['stat', () => true],
  ['pwd', () => true],
  ['grep', () => true],
  // Only known reading options: --pre, --hostname-bin and -z/--search-zip run programs.
  ['rg', option => RG_SHORT.test(option) || RG_LONG.test(option)],
  ['find', option => !/^-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/.test(option)],
])
// Shell syntax that chains, redirects or substitutes: never a single plain read.
const SHELL_SYNTAX = /[;&|<>$`\n\r]/

// Characters the shell keeps as they are outside quotes: no escapes, brace expansion, globs or tilde, which the
// shell would turn into other words (an option) after this check.
const PLAIN = /[\w./:=@%+,-]/

/**
 * The words of a command line with quotes removed, or undefined when a quote is left open or a word holds
 * anything the shell would expand: outside quotes only PLAIN characters, inside double quotes no backslash.
 */
function words(command: string): string[] | undefined {
  const result: string[] = []
  let current: string | undefined
  let quote: '"' | "'" | undefined
  for (const char of command) {
    if (quote) {
      if (char === quote) quote = undefined
      else if (quote === '"' && char === '\\') return undefined
      else current += char
    } else if (char === '"' || char === "'") {
      quote = char
      current ??= ''
    } else if (char === ' ' || char === '\t') {
      if (current !== undefined) result.push(current)
      current = undefined
    } else if (PLAIN.test(char)) {
      current = (current ?? '') + char
    } else {
      return undefined
    }
  }
  if (quote) return undefined
  if (current !== undefined) result.push(current)
  return result
}

function readOnlyCommand(command: unknown): boolean {
  if (typeof command !== 'string' || SHELL_SYNTAX.test(command)) return false
  const parts = words(command)
  if (!parts?.length) return false
  const [verb, ...args] = parts
  const optionAllowed = READ_COMMANDS.get(verb!)
  return !!optionAllowed && args.every(arg => !arg.startsWith('-') || optionAllowed(arg))
}

/** True when an untrusted turn may make this tool call: a file read or search, or reading subagent answers. */
export function untrustedToolAllowed(tool: unknown, input: unknown): boolean {
  if (typeof tool !== 'string') return false
  if (READ_TOOLS.has(tool) || READ_AGENT_TOOL.test(tool)) return true
  return SHELL_TOOLS.has(tool) && readOnlyCommand(object(input).command)
}
