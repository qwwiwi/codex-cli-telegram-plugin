// The Codex thread profile of every non-owner (member or guest) thread.
//
// S0 (live codex 0.172): a read-only thread with these feature keys off and
// asked to run `id` answered NO_SHELL with no command execution item. The
// keys go into the thread/start `config` map, the same names as config.toml.
// No MCP servers: the owner's gbrain, GitHub and other servers stay out.

import type { CodexSandboxPolicy } from './session.js'

export const PUBLIC_FEATURES_OFF = [
  'shell_tool', 'unified_exec', 'apply_patch_freeform', 'browser_use', 'computer_use', 'apps', 'plugins', 'image_generation',
] as const

export const PUBLIC_THREAD_CONFIG: Readonly<Record<string, unknown>> = Object.freeze({
  ...Object.fromEntries(PUBLIC_FEATURES_OFF.map(name => ['features.' + name, false])),
  mcp_servers: {},
})

/** thread/start and thread/resume parameters of a public thread. */
export function publicThreadParams(cwd: string, instructions: string): Record<string, unknown> {
  return {
    cwd,
    sandbox: 'read-only',
    approvalPolicy: 'never',
    // developer_instructions replaces the owner's config-level instructions in this thread.
    config: { ...PUBLIC_THREAD_CONFIG, developer_instructions: instructions },
  }
}

/** turn/start overrides of a public turn: sent every turn, so nothing earlier can widen them. */
export function publicTurnParams(cwd: string): { cwd: string; approvalPolicy: 'never'; sandboxPolicy: CodexSandboxPolicy } {
  return { cwd, approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly', networkAccess: false } }
}

/** The reply text every public turn must give when it has no shell (the /doctor canary checks it). */
export const NO_SHELL = 'NO_SHELL'
