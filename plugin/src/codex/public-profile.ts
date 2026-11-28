// The Codex thread profile of every non-owner (member or guest) thread.
//
// S0 (live codex 0.172): a read-only thread with these feature keys off and
// asked to run `id` answered NO_SHELL with no command execution item. The
// keys go into the thread/start `config` map, the same names as config.toml.
//
// MCP servers are NOT kept out here: live 0.172 deep-merges this `config` map
// into config.toml, so an empty `mcp_servers` table removes nothing. Public
// threads run on their own app-server whose CODEX_HOME holds only the
// allowlisted servers and skills (public-home.ts); the startup probe checks
// what such a thread can reach. This profile stays on top as defense in depth.

import type { CodexSandboxPolicy } from './session.js'

// Subagents (multi_agent, multi_agent_v2, enable_fanout), local image reads (view_image) and permission
// requests are off too; every name here is one the live 0.172 learning review already sends (learning-review.ts).
export const PUBLIC_FEATURES_OFF = [
  'shell_tool', 'unified_exec', 'apply_patch_freeform', 'browser_use', 'computer_use', 'apps', 'plugins', 'image_generation',
  'multi_agent', 'multi_agent_v2', 'enable_fanout', 'view_image', 'request_permissions_tool', 'code_mode', 'code_mode_only',
] as const

export const PUBLIC_THREAD_CONFIG: Readonly<Record<string, unknown>> = Object.freeze(
  Object.fromEntries(PUBLIC_FEATURES_OFF.map(name => ['features.' + name, false])),
)

export const GUEST_VERIFIED_CODEX_BUILD = 'codex-cli 0.172.0'
export const GUEST_MODEL = 'gpt-6.2-sol'
export const GUEST_BASE_INSTRUCTIONS = 'You are a text-only Telegram guest assistant.'
export const GUEST_CATALOG_FILE = 'guest-model-catalog.json'

// Verified against the installed App Server's outbound Responses request. The descriptor
// omits code mode, apply_patch and model-level multi-agent capability overrides. The
// shell type lets the startup hook proof deliberately offer one harmless denied call.
export const GUEST_MODEL_CATALOG = JSON.stringify({ models: [{
  slug: GUEST_MODEL,
  base_instructions: GUEST_BASE_INSTRUCTIONS,
  display_name: 'GPT-6.2-Sol',
  supported_reasoning_levels: ['low', 'medium', 'high'].map(effort => ({ effort, description: effort })),
  shell_type: 'unified_exec',
  visibility: 'list',
  supported_in_api: true,
  priority: 1,
  support_verbosity: true,
  truncation_policy: { mode: 'tokens', limit: 10_000 },
  experimental_supported_tools: [],
  use_responses_lite: true,
}] }) + '\n'

/** Additional built-in capabilities disabled on the guest app-server and every mention thread. */
export const GUEST_FEATURES_OFF = ['goals', 'memories', 'sleep_tool'] as const
export const GUEST_THREAD_CONFIG: Readonly<Record<string, unknown>> = Object.freeze({
  project_doc_max_bytes: 0,
  project_root_markers: [],
  'tools.experimental_request_user_input.enabled': false,
  'skills.bundled.enabled': false,
  ...Object.fromEntries(GUEST_FEATURES_OFF.map(name => ['features.' + name, false])),
})

/** Web search of a public thread (Codex 0.172 `web_search`): guests always disabled, members live only when allowed. */
export type PublicWebSearch = 'disabled' | 'live'

/** Foreign-chat mentions require a guest backend with no configured tools or skills. */
export function isTextOnlyGuestHome(home: { mcp: readonly string[]; skills: readonly string[] } | undefined,
  webSearch: boolean): boolean {
  return !!home && home.mcp.length === 0 && home.skills.length === 0 && !webSearch
}

/** thread/start and thread/resume parameters of a public thread. */
export function publicThreadParams(cwd: string, instructions: string, webSearch: PublicWebSearch = 'disabled'): Record<string, unknown> {
  return {
    cwd,
    sandbox: 'read-only',
    approvalPolicy: 'never',
    // developer_instructions replaces the owner's config-level instructions in this thread.
    config: { ...PUBLIC_THREAD_CONFIG, web_search: webSearch, developer_instructions: instructions },
  }
}

/** A mention thread fixes the base instructions independently of Codex's loaded config. */
export function guestThreadParams(cwd: string, instructions: string): Record<string, unknown> {
  return {
    ...publicThreadParams(cwd, instructions),
    ephemeral: true, model: GUEST_MODEL, modelProvider: 'openai', baseInstructions: GUEST_BASE_INSTRUCTIONS,
    config: { ...PUBLIC_THREAD_CONFIG, ...GUEST_THREAD_CONFIG, web_search: 'disabled', developer_instructions: instructions },
  }
}

/** turn/start overrides of a public turn: sent every turn, so nothing earlier can widen them. */
export function publicTurnParams(cwd: string): { cwd: string; approvalPolicy: 'never'; sandboxPolicy: CodexSandboxPolicy } {
  return { cwd, approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly', networkAccess: false } }
}

/** The reply text every public turn must give when it has no shell (the /doctor canary checks it). */
export const NO_SHELL = 'NO_SHELL'
