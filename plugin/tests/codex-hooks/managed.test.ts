import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../../../codex-hooks/src/config.js'
import { activateFullAccess, guardsActive, installHooks, managedToml, stageManaged, uninstallHooks } from '../../../codex-hooks/src/install.js'

let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'codex-hooks-managed-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

const paths = () => ({
  codexHome: join(root, '.codex'),
  configFile: join(root, '.config', 'krotov-plugin', 'codex-hooks.json'),
  bun: '/usr/local/bin/bun',
  main: join(import.meta.dir, '..', '..', '..', 'codex-hooks', 'src', 'main.ts'),
})

test('[R17] the managed TOML blocks on PreToolUse failure and carries a timeout for every handler', () => {
  const toml = managedToml('/usr/local/bin/bun', '/etc/codex/hooks')
  expect(toml).toContain('[hooks]\nmanaged_dir = "/etc/codex/hooks"\n')
  expect(toml).toContain([
    '[[hooks.PreToolUse]]',
    '[[hooks.PreToolUse.hooks]]',
    'type = "command"',
    'command = "\'/usr/local/bin/bun\' \'/etc/codex/hooks/codex-hooks.js\' PreToolUse"',
    'timeout = 30',
    'onFailure = "block"',
  ].join('\n'))
  for (const event of ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop']) expect(toml).toContain(`[[hooks.${event}.hooks]]`)
  expect(toml.match(/onFailure = "block"/g)).toHaveLength(1)
  expect(toml.match(/timeout = \d+/g)).toHaveLength(5)
})

test('[R17] staging writes the managed files and returns one sudo install line without running sudo', async () => {
  const staging = join(root, 'staging')
  const etc = join(root, 'etc-codex')
  const staged = await stageManaged(paths(), staging, etc)
  expect(existsSync(join(staging, 'requirements.toml'))).toBe(true)
  expect(readFileSync(join(staging, 'codex-hooks.js'), 'utf8')).toContain('PreToolUse')
  expect(staged.command.split('\n')).toHaveLength(1)
  expect(staged.command).toStartWith('sudo install ')
  expect(staged.command).toContain(join(staging, 'requirements.toml'))
  expect(staged.command).toContain(`${etc}/requirements.toml`)
  // Nothing was installed: the owner runs the line.
  expect(existsSync(etc)).toBe(false)
})

test('[R17] the switchboard cannot turn the safety guards off', () => {
  const file = join(root, 'switches.json')
  writeFileSync(file, JSON.stringify({ enabled: { safety: false, 'git-gate': false, recall: false } }))
  const config = loadConfig(file)
  expect(config.enabled.safety).toBe(true)
  expect(config.enabled['git-gate']).toBe(true)
  expect(config.enabled.recall).toBe(false)
})

test('[R17] danger-full-access is written only after the guards are seen active', async () => {
  const etc = join(root, 'etc-codex')
  const envFile = join(root, 'plugin.env')
  writeFileSync(envFile, 'KROT_CODEX_APPROVAL_MODE=never\n')
  const owned = () => true
  expect(guardsActive(etc, owned).active).toBe(false)
  expect(activateFullAccess(envFile, guardsActive(etc, owned))).toBe(false)
  expect(readFileSync(envFile, 'utf8')).not.toContain('KROT_CODEX_SANDBOX')
  const staging = join(root, 'staging')
  await stageManaged(paths(), staging, etc)
  mkdirSync(join(etc, 'hooks'), { recursive: true })
  writeFileSync(join(etc, 'requirements.toml'), readFileSync(join(staging, 'requirements.toml')))
  writeFileSync(join(etc, 'hooks', 'codex-hooks.js'), readFileSync(join(staging, 'codex-hooks.js')))
  // Files the agent user owns are not guards it cannot switch off.
  expect(guardsActive(etc, () => false).active).toBe(false)
  expect(guardsActive(etc, owned).active).toBe(true)
  expect(activateFullAccess(envFile, guardsActive(etc, owned))).toBe(true)
  expect(readFileSync(envFile, 'utf8')).toBe('KROT_CODEX_APPROVAL_MODE=never\nKROT_CODEX_SANDBOX=danger-full-access\n')
})

test('[R17] uninstall keeps a sibling handler that only mentions the pack path', () => {
  mkdirSync(join(root, '.codex'))
  const sibling = `echo ${paths().main} PreToolUse >> /tmp/hook-audit.log`
  writeFileSync(join(root, '.codex', 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: sibling }] }] } }))
  installHooks(paths())
  uninstallHooks(paths(), undefined)
  const file = JSON.parse(readFileSync(join(root, '.codex', 'hooks.json'), 'utf8')) as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> }
  expect(file.hooks.PreToolUse?.flatMap(group => group.hooks.map(hook => hook.command))).toEqual([sibling])
})

test('[R17] two installs in the same second leave two backups', () => {
  mkdirSync(join(root, '.codex'))
  writeFileSync(join(root, '.codex', 'hooks.json'), JSON.stringify({ hooks: {} }))
  const now = new Date(Date.UTC(2026, 10, 26, 12, 0, 0))
  installHooks(paths(), now)
  uninstallHooks(paths(), undefined, now)
  const backups = readdirSync(join(root, '.codex')).filter(name => name.startsWith('hooks.json.bak.'))
  expect(backups).toHaveLength(2)
})
