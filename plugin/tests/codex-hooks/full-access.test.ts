import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fullAccessGuards, managedListing, PACK_EVENTS, uninstallHooks, type ListedHook } from '../../../codex-hooks/src/install.js'
import { startupSandbox } from '../../src/codex/full-access.js'
import { runDoctor } from '../../scripts/doctor.js'

let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'codex-hooks-full-access-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

const etc = '/etc/codex'
const managed = (extra: Partial<ListedHook> = {}): ListedHook[] => PACK_EVENTS.map(event => ({
  eventName: event, sourcePath: `${etc}/requirements.toml`, command: `'${etc}/hooks/run' ${event}`, ...extra,
}))
const active = () => ({ active: true, why: 'ok' })

describe('v0.4 control: full access only with live guards', () => {
  test('[R17] uninstall resets the sandbox setting', () => {
    const envFile = join(root, '.env')
    writeFileSync(envFile, 'KROT_CODEX_HOOKS=1\nKROT_CODEX_SANDBOX=danger-full-access\nOTHER=1\n')
    const paths = { codexHome: join(root, '.codex'), configFile: join(root, 'c.json'), bun: process.execPath, main: '/x/codex-hooks/src/main.ts' }
    expect(uninstallHooks(paths, envFile).envChanged).toBe(true)
    expect(readFileSync(envFile, 'utf8')).toBe('OTHER=1\n')
  })

  test('[R17] Codex must list every managed hook from requirements.toml', () => {
    expect(managedListing(managed(), etc).ok).toBe(true)
    // Only the user-level copy is loaded: Codex never picked up requirements.toml.
    expect(managedListing(managed({ sourcePath: '/home/u/.codex/hooks.json' }), etc).ok).toBe(false)
    expect(managedListing(managed().slice(1), etc).ok).toBe(false)
    expect(managedListing(managed({ command: "'/tmp/run' PreToolUse" }), etc).ok).toBe(false)
    expect(managedListing([], etc).ok).toBe(false)
  })

  test('[R17] a managed hook that Codex lists as disabled or untrusted does not count', () => {
    expect(managedListing(managed({ enabled: false }), etc).ok).toBe(false)
    expect(managedListing(managed({ trustStatus: 'untrusted' }), etc).ok).toBe(false)
  })

  test('[R17] full access needs the live guards and the Codex listing; a Codex without hooks/list fails closed', async () => {
    expect((await fullAccessGuards(etc, async () => managed(), active)).active).toBe(true)
    expect((await fullAccessGuards(etc, async () => managed(), () => ({ active: false, why: 'нет файла' }))).active).toBe(false)
    const unsupported = await fullAccessGuards(etc, async () => { throw new Error('method not found') }, active)
    expect(unsupported.active).toBe(false)
    expect(unsupported.why).toContain('hooks/list')
    expect((await fullAccessGuards(etc, async () => [], active)).active).toBe(false)
  })

  test('[R17] the bridge falls back to workspace-write at startup when the guards are not live', async () => {
    let checked = 0
    const failing = async () => { checked++; return { active: false, why: 'нет /etc/codex/requirements.toml' } }
    expect(await startupSandbox('danger-full-access', failing)).toEqual({ sandbox: 'workspace-write', fallback: 'нет /etc/codex/requirements.toml' })
    expect(await startupSandbox('danger-full-access', async () => { throw new Error('boom') })).toMatchObject({ sandbox: 'workspace-write' })
    expect(await startupSandbox('danger-full-access', async () => active())).toEqual({ sandbox: 'danger-full-access' })
    expect(await startupSandbox('workspace-write', failing)).toEqual({ sandbox: 'workspace-write' })
    expect(await startupSandbox(undefined, failing)).toEqual({ sandbox: undefined })
    expect(checked).toBe(1)
  })

  test('[R17] /doctor reports the startup fallback', async () => {
    const checks = await runDoctor({ KROT_CODEX_SANDBOX: 'danger-full-access', KROT_CODEX_SANDBOX_FALLBACK: 'нет /etc/codex/requirements.toml' }, {
      checkCodex: () => ({ status: 'ok', message: 'Codex CLI готов' }),
      telegram: async () => null,
    })
    const fallback = checks.find(check => check.message.includes('workspace-write'))
    expect(fallback?.status).toBe('error')
    expect(fallback?.message).toContain('нет /etc/codex/requirements.toml')
  })
})
