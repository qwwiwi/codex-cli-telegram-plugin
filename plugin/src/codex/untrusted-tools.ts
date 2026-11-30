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
  // --pre runs a program on every file; -z/--search-zip runs decompressors.
  ['rg', option => !/^--(?:pre|search-zip)(?:=|$)/.test(option) && !/^-[^-]*z/.test(option)],
  ['find', option => !/^-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/.test(option)],
])
// Shell syntax that chains, redirects or substitutes: never a single plain read.
const SHELL_SYNTAX = /[;&|<>$`\n\r]/

/** The words of a command line with quotes removed, or undefined when a quote is left open. */
function words(command: string): string[] | undefined {
  const result: string[] = []
  let current: string | undefined
  let quote: '"' | "'" | undefined
  for (const char of command) {
    if (quote) {
      if (char === quote) quote = undefined
      else current += char
    } else if (char === '"' || char === "'") {
      quote = char
      current ??= ''
    } else if (char === ' ' || char === '\t') {
      if (current !== undefined) result.push(current)
      current = undefined
    } else {
      current = (current ?? '') + char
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
