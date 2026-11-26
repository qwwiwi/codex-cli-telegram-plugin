import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkHooksPack, defaultPaths, installHooks, PACK_EVENTS } from '../../../codex-hooks/src/install.js'

let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'codex-hooks-install-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

const paths = () => ({
  codexHome: join(root, '.codex'),
  configFile: join(root, '.config', 'krotov-plugin', 'codex-hooks.json'),
  bun: '/usr/local/bin/bun',
  main: join(import.meta.dir, '..', '..', '..', 'codex-hooks', 'src', 'main.ts'),
})

test('[R17] the installer registers every event and keeps foreign hooks', () => {
  mkdirSync(join(root, '.codex'))
  const foreign = { type: 'command', command: '/opt/other-hook.sh' }
  writeFileSync(join(root, '.codex', 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [foreign] }] } }))
  installHooks(paths())
  installHooks(paths())
  const file = JSON.parse(readFileSync(join(root, '.codex', 'hooks.json'), 'utf8'))
  for (const event of PACK_EVENTS) {
    const commands = file.hooks[event].flatMap((group: { hooks: Array<{ command: string; type: string }> }) => group.hooks)
    expect(commands.filter((hook: { command: string }) => hook.command.includes('main.ts'))).toHaveLength(1)
    expect(commands.find((hook: { command: string }) => hook.command.includes('main.ts'))?.command).toEndWith(` ${event}`)
  }
  expect(JSON.stringify(file.hooks.PreToolUse)).toContain('/opt/other-hook.sh')
  const config = JSON.parse(readFileSync(paths().configFile, 'utf8'))
  expect(Object.values(config.enabled).every(Boolean)).toBe(true)
})

test('[R17] the installer keeps an existing switchboard file', () => {
  mkdirSync(join(root, '.config', 'krotov-plugin'), { recursive: true })
  writeFileSync(paths().configFile, JSON.stringify({ enabled: { recall: false } }))
  installHooks(paths())
  expect(JSON.parse(readFileSync(paths().configFile, 'utf8')).enabled.recall).toBe(false)
})

test('[R17] the switches file defaults to the plugin config dir and CODEX_HOOKS_CONFIG overrides it', () => {
  expect(defaultPaths({ HOME: root }).configFile).toBe(join(root, '.config', 'krotov-plugin', 'codex-hooks.json'))
  expect(defaultPaths({ HOME: root, CODEX_HOOKS_CONFIG: '/x/hooks.json' }).configFile).toBe('/x/hooks.json')
})

test('[R17] doctor reports a missing pack as an error', async () => {
  const checks = await checkHooksPack(paths(), async () => [])
  expect(checks[0]?.status).toBe('error')
  expect(checks[0]?.message).toContain('--hooks')
})

test('[R17] doctor passes only when every pack hook is trusted', async () => {
  installHooks(paths())
  const hooksFile = join(root, '.codex', 'hooks.json')
  const entries = (status: string) => PACK_EVENTS.map(eventName => ({ eventName, sourcePath: hooksFile, trustStatus: status }))
  expect((await checkHooksPack(paths(), async () => entries('trusted'))).map(check => check.status)).toEqual(['ok', 'ok'])
  const untrusted = await checkHooksPack(paths(), async () => entries('untrusted'))
  expect(untrusted[1]?.status).toBe('warning')
  expect(untrusted[1]?.message).toMatch(/довер/)
  const unknown = await checkHooksPack(paths(), async () => { throw new Error('no app-server') })
  expect(unknown[1]?.status).toBe('warning')
})
