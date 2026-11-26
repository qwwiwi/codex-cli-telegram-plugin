import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  loadPublicPolicy, preparePublicHome, publicCodexEnv, publicRolesSummary, type PublicPolicy,
} from '../../src/codex/public-home.js'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const OWNER_CONFIG = [
  'model = "gpt-owner"',
  '[mcp_servers.gbrain]',
  'url = "https://brain.example/mcp"',
  'bearer_token_env_var = "GBRAIN_BEARER"',
  '[mcp_servers.repohost]',
  'command = "repohost-mcp"',
  'env = { REPOHOST_TOKEN = "owner_secret_value" }',
  '[mcp_servers.docs]',
  'command = "docs-mcp"',
  'args = ["--read-only", "quote\\"d"]',
  '',
].join('\n')

function setup(policyText?: string) {
  const base = mkdtempSync(join(tmpdir(), 'krot-public-home-'))
  dirs.push(base)
  const state = join(base, 'state')
  const owner = join(base, 'owner-codex')
  mkdirSync(state)
  mkdirSync(owner)
  writeFileSync(join(owner, 'config.toml'), OWNER_CONFIG)
  writeFileSync(join(owner, 'auth.json'), '{"tokens":"owner-login"}')
  for (const name of ['faq', 'pricing']) {
    mkdirSync(join(state, 'public-skills', name), { recursive: true })
    writeFileSync(join(state, 'public-skills', name, 'SKILL.md'), '---\nname: ' + name + '\n---\n')
  }
  if (policyText !== undefined) writeFileSync(join(state, 'public-access.toml'), policyText)
  const policy = loadPublicPolicy(state, {})
  return { base, state, owner, policy, home: (role: string) => join(state, 'codex-public', role) }
}

test('S4 allowlist: defaults give both roles every public skill, no MCP and no web search', () => {
  const { policy, state } = setup()
  expect(policy.skillsDir).toBe(join(state, 'public-skills'))
  expect(policy.roles.member).toEqual({ skills: 'all', mcp: [], webSearch: false })
  expect(policy.roles.guest).toEqual({ skills: 'all', mcp: [], webSearch: false })
})

test('S4 allowlist: the public home has no owner MCP server, only the login, and is private', () => {
  const { policy, owner, home } = setup()
  const prepared = preparePublicHome({ role: 'member', policy, home: home('member'), ownerCodexHome: owner })
  const config = readFileSync(join(home('member'), 'config.toml'), 'utf8')
  expect(config).not.toContain('mcp_servers')
  expect(config).not.toContain('gbrain')
  expect(config).not.toContain('gpt-owner')
  const parsed = Bun.TOML.parse(config) as { features: Record<string, boolean> }
  for (const key of ['shell_tool', 'unified_exec', 'apply_patch_freeform', 'apps', 'plugins']) expect(parsed.features[key]).toBe(false)
  // Account connectors off twice: features.apps and the default of every app.
  expect((Bun.TOML.parse(config) as { apps?: { _default?: { enabled?: boolean } } }).apps?._default?.enabled).toBe(false)
  expect(readFileSync(join(home('member'), 'auth.json'), 'utf8')).toBe('{"tokens":"owner-login"}')
  expect(statSync(join(home('member'), 'auth.json')).mode & 0o777).toBe(0o600)
  expect(statSync(home('member')).mode & 0o777).toBe(0o700)
  expect(prepared).toMatchObject({ role: 'member', skills: ['faq', 'pricing'], mcp: [], webSearch: false })
  expect(existsSync(join(home('member'), 'skills', 'faq', 'SKILL.md'))).toBe(true)
  expect(statSync(join(home('member'), 'skills', 'faq', 'SKILL.md')).mode & 0o222).toBe(0)
  // A second start rewrites the read-only copy without failing.
  expect(() => preparePublicHome({ role: 'member', policy, home: home('member'), ownerCodexHome: owner })).not.toThrow()
})

test('S4 allowlist: only listed skills are copied; an unknown or symlinked skill refuses to start', () => {
  const { policy, owner, home, state } = setup('[guest]\nskills = ["faq"]\n')
  expect(preparePublicHome({ role: 'guest', policy, home: home('guest'), ownerCodexHome: owner }).skills).toEqual(['faq'])
  expect(existsSync(join(home('guest'), 'skills', 'pricing'))).toBe(false)
  const unknown = { ...policy, roles: { ...policy.roles, guest: { ...policy.roles.guest, skills: ['nope'] } } } satisfies PublicPolicy
  expect(() => preparePublicHome({ role: 'guest', policy: unknown, home: home('guest'), ownerCodexHome: owner })).toThrow('nope')
  symlinkSync(join(owner, 'auth.json'), join(state, 'public-skills', 'faq', 'leak.json'))
  expect(() => preparePublicHome({ role: 'guest', policy, home: home('guest'), ownerCodexHome: owner })).toThrow('symlink')
})

test('S4 allowlist: a listed MCP server is copied; one with credentials needs public_safe; unknown names refuse', () => {
  const ok = setup('[member]\nmcp = ["docs"]\n')
  const prepared = preparePublicHome({ role: 'member', policy: ok.policy, home: ok.home('member'), ownerCodexHome: ok.owner })
  expect(prepared.mcp).toEqual(['docs'])
  const parsed = Bun.TOML.parse(readFileSync(join(ok.home('member'), 'config.toml'), 'utf8')) as Record<string, Record<string, unknown>>
  expect(Object.keys(parsed.mcp_servers!)).toEqual(['docs'])
  expect(parsed.mcp_servers!.docs).toEqual({ command: 'docs-mcp', args: ['--read-only', 'quote"d'] })
  // The guest of the same setup still gets no MCP server.
  const guest = preparePublicHome({ role: 'guest', policy: ok.policy, home: ok.home('guest'), ownerCodexHome: ok.owner })
  expect(guest.mcp).toEqual([])
  expect(readFileSync(join(ok.home('guest'), 'config.toml'), 'utf8')).not.toContain('docs')

  for (const name of ['repohost', 'gbrain']) {
    const risky = setup('[member]\nmcp = ["' + name + '"]\n')
    expect(() => preparePublicHome({ role: 'member', policy: risky.policy, home: risky.home('member'), ownerCodexHome: risky.owner }))
      .toThrow('public_safe')
  }
  const marked = setup('[member]\nmcp = [{ name = "repohost", public_safe = true }]\n')
  preparePublicHome({ role: 'member', policy: marked.policy, home: marked.home('member'), ownerCodexHome: marked.owner })
  expect(readFileSync(join(marked.home('member'), 'config.toml'), 'utf8')).toContain('repohost')

  const missing = setup('[member]\nmcp = ["nowhere"]\n')
  expect(() => preparePublicHome({ role: 'member', policy: missing.policy, home: missing.home('member'), ownerCodexHome: missing.owner }))
    .toThrow('nowhere')
})

test('S4 allowlist: web search only for a member that has it on; a guest cannot get it', () => {
  const { policy, owner, home } = setup('[member]\nweb_search = true\n')
  expect(preparePublicHome({ role: 'member', policy, home: home('member'), ownerCodexHome: owner }).webSearch).toBe(true)
  expect(readFileSync(join(home('member'), 'config.toml'), 'utf8')).toContain('web_search = "live"')
  preparePublicHome({ role: 'guest', policy, home: home('guest'), ownerCodexHome: owner })
  expect(readFileSync(join(home('guest'), 'config.toml'), 'utf8')).toContain('web_search = "disabled"')
})

test('S4 allowlist: a guest with web_search or an unknown key is a config error', () => {
  expect(() => setup('[guest]\nweb_search = true\n')).toThrow('guest')
  expect(() => setup('[member]\nshell = true\n')).toThrow()
})

test('S4 allowlist: no login file in the owner CODEX_HOME refuses to start', () => {
  const { policy, owner, home } = setup()
  rmSync(join(owner, 'auth.json'))
  expect(() => preparePublicHome({ role: 'member', policy, home: home('member'), ownerCodexHome: owner })).toThrow('auth.json')
})

test('S4 allowlist: the public Codex env keeps owner credentials out and points HOME and CODEX_HOME at the public home', () => {
  const env = publicCodexEnv({
    PATH: '/usr/bin', LANG: 'ru_RU.UTF-8', HOME: '/home/owner', CODEX_HOME: '/home/owner/.codex',
    GBRAIN_BEARER: 'secret', REPOHOST_TOKEN: 'owner-token',TELEGRAM_BOT_TOKEN: 'bot',
  }, '/state/codex-public/guest')
  expect(env).toEqual({ PATH: '/usr/bin', LANG: 'ru_RU.UTF-8', HOME: '/state/codex-public/guest', CODEX_HOME: '/state/codex-public/guest' })
})

test('S4 allowlist: /doctor lists what each role may use', () => {
  const lines = publicRolesSummary([
    { role: 'member', home: '/h/m', skills: ['faq'], mcp: ['docs'], webSearch: true },
    { role: 'guest', home: '/h/g', skills: [], mcp: [], webSearch: false },
  ])
  expect(lines[0]).toContain('Участник')
  expect(lines[0]).toContain('faq')
  expect(lines[0]).toContain('docs')
  expect(lines[0]).toContain('веб-поиск: да')
  expect(lines[1]).toContain('Гость')
  expect(lines[1]).toContain('навыки: нет')
  expect(lines[1]).toContain('веб-поиск: нет')
})
