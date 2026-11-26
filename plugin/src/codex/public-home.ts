// The public (member and guest) Codex homes for KROT_MULTIUSER=1.
//
// Every public role runs on its own `codex app-server` with its own CODEX_HOME,
// a bridge-owned folder under the state directory (mode 700). Its config.toml
// is written from scratch at every start from an explicit allowlist: the
// skills listed for the role (copied read-only from the owner-chosen
// public-skills folder) and the MCP servers listed for the role (copied from
// the owner's config.toml). Nothing else of the owner's Codex config reaches
// it; only auth.json (the ChatGPT login) is copied. The owner's
// own servers (gbrain, GitHub, anything with credentials) are never copied
// unless listed, and a listed entry that carries credentials needs
// `public_safe = true`.
//
// Allowlist file: KROT_PUBLIC_CONFIG or <state>/public-access.toml
//   skills_dir = "public-skills"           # default; relative to the state directory
//   [member]
//   skills = "all"                          # or ["faq", "pricing"]
//   mcp = ["docs", { name = "search", public_safe = true }]
//   web_search = false                      # members only
//   [guest]
//   skills = "all"
//   mcp = []

import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'

import { PUBLIC_FEATURES_OFF } from './public-profile.js'

export type PublicRole = 'member' | 'guest'
export const PUBLIC_ROLES: readonly PublicRole[] = ['member', 'guest']

export interface McpAllow { name: string; publicSafe: boolean }
export interface RolePolicy { skills: 'all' | string[]; mcp: McpAllow[]; webSearch: boolean }
export interface PublicPolicy { skillsDir: string; roles: Record<PublicRole, RolePolicy> }

/** What one public home was built with; /doctor and the startup probe compare against it. */
export interface PreparedHome {
  role: PublicRole
  home: string
  skills: string[]
  mcp: string[]
  webSearch: boolean
  /** Environment variable names the copied public_safe MCP servers read. */
  envVars?: string[]
}

const NAME = /^[A-Za-z0-9_-]{1,64}$/u
const name = z.string().regex(NAME, 'names are 1-64 letters, digits, _ or -')
const mcpEntry = z.union([name, z.object({ name, public_safe: z.boolean().default(false) }).strict()])
const roleSchema = z.object({
  skills: z.union([z.literal('all'), z.array(name)]).default('all'),
  mcp: z.array(mcpEntry).default([]),
  web_search: z.boolean().default(false),
}).strict()
const fileSchema = z.object({
  skills_dir: z.string().min(1).optional(),
  member: roleSchema.default({}),
  guest: roleSchema.default({}),
}).strict()

// Keys of an MCP entry that carry or point at a credential.
const CREDENTIAL_KEYS = new Set(['env', 'env_vars', 'http_headers', 'env_http_headers', 'bearer_token', 'bearer_token_env_var'])
const CREDENTIAL_LIKE = /token|secret|password|auth|header|cookie|key/iu

// Process environment a public app-server keeps; HOME and CODEX_HOME point at the public home.
const PUBLIC_ENV = /^(PATH|USER|LOGNAME|SHELL|LANG|LC_\w+|TERM|TMPDIR|TEMP|TMP)$/u

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

/** Reads the public allowlist; a missing default file gives the defaults. Throws on anything it does not understand. */
export function loadPublicPolicy(stateRoot: string, env: Record<string, string | undefined>): PublicPolicy {
  const explicit = env.KROT_PUBLIC_CONFIG?.trim()
  const path = explicit ? resolve(stateRoot, explicit) : join(stateRoot, 'public-access.toml')
  let raw: unknown = {}
  if (explicit || existsSync(path)) {
    try {
      raw = Bun.TOML.parse(readFileSync(path, 'utf8'))
    } catch {
      throw new Error('The public allowlist ' + path + ' is missing or is not valid TOML')
    }
  }
  const parsed = fileSchema.safeParse(raw)
  if (!parsed.success) {
    throw new Error('The public allowlist ' + path + ' is invalid: ' +
      parsed.error.issues.map(issue => issue.path.join('.') + ' ' + issue.message).join('; '))
  }
  if (parsed.data.guest.web_search) throw new Error('web_search is for members only; remove it from [guest]')
  const role = (input: z.infer<typeof roleSchema>): RolePolicy => ({
    skills: input.skills,
    mcp: input.mcp.map(entry => typeof entry === 'string' ? { name: entry, publicSafe: false } : { name: entry.name, publicSafe: entry.public_safe }),
    webSearch: input.web_search,
  })
  return {
    skillsDir: resolve(stateRoot, parsed.data.skills_dir ?? 'public-skills'),
    roles: { member: role(parsed.data.member), guest: role(parsed.data.guest) },
  }
}

function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/u.test(key) ? key : JSON.stringify(key)
}

// TOML inline values; JSON string escapes are valid TOML basic-string escapes.
function tomlValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) return '[' + value.map(tomlValue).join(', ') + ']'
  if (value !== null && typeof value === 'object') {
    return '{ ' + Object.entries(value).map(([key, item]) => tomlKey(key) + ' = ' + tomlValue(item)).join(', ') + ' }'
  }
  throw new Error('An MCP server entry holds a value the bridge cannot copy')
}

function carriesCredentials(entry: Record<string, unknown>): boolean {
  return Object.keys(entry).some(key => CREDENTIAL_KEYS.has(key) || CREDENTIAL_LIKE.test(key))
}

// Variable names a copied server reads from the environment (public_safe entries only).
function envVarNames(entry: Record<string, unknown>): string[] {
  const names: string[] = []
  if (Array.isArray(entry.env_vars)) names.push(...entry.env_vars.filter((item): item is string => typeof item === 'string'))
  if (typeof entry.bearer_token_env_var === 'string') names.push(entry.bearer_token_env_var)
  names.push(...Object.values(record(entry.env_http_headers)).filter((item): item is string => typeof item === 'string'))
  return names
}

// Copies a skill folder read-only (files 0444; folders stay 0700 so a plain rm still works); a symlink could point anywhere, so it refuses to start.
function copySkill(source: string, target: string): void {
  const stat = lstatSync(source)
  if (stat.isSymbolicLink()) throw new Error('Public skill file ' + source + ' is a symlink; copy the real file instead')
  if (stat.isDirectory()) {
    mkdirSync(target, { mode: 0o700 })
    for (const entry of readdirSync(source)) copySkill(join(source, entry), join(target, entry))
  } else if (stat.isFile()) {
    copyFileSync(source, target)
    chmodSync(target, 0o444)
  } else {
    throw new Error('Public skill file ' + source + ' is not a regular file')
  }
}

function availableSkills(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && NAME.test(entry.name) && existsSync(join(dir, entry.name, 'SKILL.md')))
    .map(entry => entry.name)
    .sort()
}

/**
 * Builds (or rebuilds) the CODEX_HOME of one public role from the allowlist.
 * Throws, and multi-user mode does not start, on any entry it cannot copy safely.
 */
export function preparePublicHome(input: {
  role: PublicRole; policy: PublicPolicy; home: string; ownerCodexHome: string
}): PreparedHome {
  const { role, policy, home, ownerCodexHome } = input
  const rolePolicy = policy.roles[role]
  // Skills: every name must exist in the public skills folder.
  const available = availableSkills(policy.skillsDir)
  const skills = rolePolicy.skills === 'all' ? available : [...new Set(rolePolicy.skills)]
  for (const skill of skills) {
    if (!available.includes(skill)) throw new Error('Public skill "' + skill + '" for ' + role + ' is not in ' + policy.skillsDir)
  }
  // MCP: only listed servers of the owner's config.toml, credentials only when marked public_safe.
  const ownerConfigPath = join(ownerCodexHome, 'config.toml')
  let ownerServers: Record<string, unknown> = {}
  if (rolePolicy.mcp.length) {
    try {
      ownerServers = record(record(Bun.TOML.parse(readFileSync(ownerConfigPath, 'utf8'))).mcp_servers)
    } catch {
      throw new Error('Cannot read the MCP servers of the owner Codex config ' + ownerConfigPath)
    }
  }
  const mcpLines: string[] = []
  const envVars: string[] = []
  for (const allow of rolePolicy.mcp) {
    const entry = ownerServers[allow.name]
    if (entry === undefined || Object.keys(record(entry)).length === 0) {
      throw new Error('MCP server "' + allow.name + '" for ' + role + ' is not defined in ' + ownerConfigPath)
    }
    const server = record(entry)
    if (carriesCredentials(server) && !allow.publicSafe) {
      throw new Error('MCP server "' + allow.name + '" carries credentials (env, headers or a bearer token); ' +
        'mark it { name = "' + allow.name + '", public_safe = true } in the public allowlist to give it to ' + role)
    }
    envVars.push(...envVarNames(server))
    mcpLines.push('', '[mcp_servers.' + tomlKey(allow.name) + ']',
      ...Object.entries(server).map(([key, value]) => tomlKey(key) + ' = ' + tomlValue(value)))
  }
  const auth = join(ownerCodexHome, 'auth.json')
  if (!existsSync(auth)) throw new Error('The owner CODEX_HOME has no auth.json (the ChatGPT login file); the public Codex cannot log in')

  mkdirSync(dirname(home), { recursive: true, mode: 0o700 })
  mkdirSync(home, { recursive: true, mode: 0o700 })
  chmodSync(home, 0o700)
  const skillsRoot = join(home, 'skills')
  rmSync(skillsRoot, { recursive: true, force: true })
  mkdirSync(skillsRoot, { mode: 0o700 })
  for (const skill of skills) copySkill(join(policy.skillsDir, skill), join(skillsRoot, skill))

  const config = [
    '# Written by the Telegram bridge at every start: the Codex home of ' + role + ' threads. Do not edit;',
    '# change public-access.toml instead.',
    'web_search = ' + JSON.stringify(rolePolicy.webSearch && role === 'member' ? 'live' : 'disabled'),
    '',
    '[features]',
    ...PUBLIC_FEATURES_OFF.map(feature => feature + ' = false'),
    '',
    '# Account (ChatGPT) connectors off for every app, on top of features.apps = false.',
    '[apps._default]',
    'enabled = false',
    ...mcpLines,
    '',
  ].join('\n')
  writeFileSync(join(home, 'config.toml'), config, { mode: 0o600 })
  chmodSync(join(home, 'config.toml'), 0o600)
  copyFileSync(auth, join(home, 'auth.json'))
  chmodSync(join(home, 'auth.json'), 0o600)
  return {
    role, home, skills, mcp: rolePolicy.mcp.map(allow => allow.name),
    webSearch: rolePolicy.webSearch && role === 'member', envVars: [...new Set(envVars)],
  }
}

/** Environment of a public app-server: no owner credentials, HOME and CODEX_HOME at the public home. */
export function publicCodexEnv(env: Record<string, string | undefined>, home: string, passVars: readonly string[] = []):
  Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && (PUBLIC_ENV.test(key) || passVars.includes(key))) result[key] = value
  }
  result.HOME = home
  result.CODEX_HOME = home
  return result
}

const ROLE_LABEL: Record<PublicRole, string> = { member: 'Участник', guest: 'Гость' }

/** /doctor lines: what each public role may use. */
export function publicRolesSummary(prepared: readonly PreparedHome[]): string[] {
  const list = (items: readonly string[]) => items.length ? items.join(', ') : 'нет'
  return prepared.map(home => ROLE_LABEL[home.role] + ': навыки: ' + list(home.skills) + '; MCP: ' + list(home.mcp) +
    '; веб-поиск: ' + (home.webSearch ? 'да' : 'нет') + '; команды и запись файлов: нет')
}
