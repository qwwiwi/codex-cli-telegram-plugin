// Codex 0.172 command hooks have no onFailure field: a PreToolUse hook that crashes, exits with
// another code, is killed or times out lets the tool run. The pack itself must turn every such
// failure of the bridge user's PreToolUse into the blocking form (exit 2, reason on stderr), and
// stay a pure no-op (exit 0, no output) for a user a trusted bridge-uid proves is not the bridge.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runMain } from '../../../codex-hooks/src/entry.js'
import { guardsActive, launcherScript, managedCheck, managedToml, stageManaged } from '../../../codex-hooks/src/install.js'
import { BRIDGE_UID_FILE, hookScope } from '../../../codex-hooks/src/scope.js'
import type { Runner } from '../../../codex-hooks/src/types.js'

const myUid = process.getuid?.() ?? 1000
const noProcess: Runner = () => ({ code: 1, stdout: '' })

let root = ''
let managedDir = ''
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'codex-hooks-fail-closed-'))
  managedDir = join(root, 'etc-codex', 'hooks')
  mkdirSync(managedDir, { recursive: true })
  chmodSync(join(root, 'etc-codex'), 0o755)
  chmodSync(managedDir, 0o755)
})
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

// A managed dir whose launcher trusts the test runner as the owner of bridge-uid, with a fake bun.
function fixture(bun: string | undefined, bridgeUid: number, options: { timeoutS?: number; trustedOwnerUid?: number } = {}): string {
  writeFileSync(join(managedDir, BRIDGE_UID_FILE), `${bridgeUid}\n`)
  chmodSync(join(managedDir, BRIDGE_UID_FILE), 0o644)
  if (bun !== undefined) {
    writeFileSync(join(managedDir, 'bun'), bun)
    chmodSync(join(managedDir, 'bun'), 0o755)
  }
  const launcher = join(managedDir, 'run')
  writeFileSync(launcher, launcherScript(managedDir, { trustedOwnerUid: options.trustedOwnerUid ?? myUid, ...(options.timeoutS ? { timeoutS: options.timeoutS } : {}) }))
  chmodSync(launcher, 0o755)
  return launcher
}

const launch = (launcher: string, event: string, stdin = '{}') => {
  const child = Bun.spawnSync([launcher, event], { cwd: root, stdin: Buffer.from(stdin), stdout: 'pipe', stderr: 'pipe', timeout: 15_000,
    env: { PATH: '/usr/bin:/bin', HOME: root } })
  return { code: child.exitCode, signal: child.signalCode ?? null, stdout: child.stdout.toString(), stderr: child.stderr.toString() }
}

const expectBlocked = (result: ReturnType<typeof launch>) => {
  expect({ code: result.code, signal: result.signal }).toEqual({ code: 2, signal: null })
  // Codex takes the block reason of an exit 2 from stderr; it must not be empty.
  expect(result.stderr).toContain('Заблокировано')
}
const expectNoOp = (result: ReturnType<typeof launch>) => {
  expect(result).toEqual({ code: 0, signal: null, stdout: '', stderr: '' })
}

const CRASH = '#!/bin/sh\necho "partial {" \necho boom >&2\nexit 1\n'
const KILLED = '#!/bin/sh\nkill -9 $$\n'
const HANG = '#!/bin/sh\nexec sleep 30\n'

test('[fail-closed] a crashing bun blocks the bridge user PreToolUse and is a no-op for another user', () => {
  expectBlocked(launch(fixture(CRASH, myUid), 'PreToolUse'))
  expectNoOp(launch(fixture(CRASH, myUid + 1), 'PreToolUse'))
  expectNoOp(launch(fixture(CRASH, myUid + 1), 'Stop'))
})

test('[fail-closed] a missing bun blocks the bridge user PreToolUse and is a no-op for another user', () => {
  expectBlocked(launch(fixture(undefined, myUid), 'PreToolUse'))
  expectNoOp(launch(fixture(undefined, myUid + 1), 'PreToolUse'))
})

test('[fail-closed] a bun killed by a signal blocks the bridge user PreToolUse', () => {
  expectBlocked(launch(fixture(KILLED, myUid), 'PreToolUse'))
  expectNoOp(launch(fixture(KILLED, myUid + 1), 'PreToolUse'))
})

test('[fail-closed] a hanging bun is stopped by the launcher deadline and blocks the bridge user PreToolUse', () => {
  const started = Date.now()
  expectBlocked(launch(fixture(HANG, myUid, { timeoutS: 1 }), 'PreToolUse'))
  expect(Date.now() - started).toBeLessThan(10_000)
  expectNoOp(launch(fixture(HANG, myUid + 1, { timeoutS: 1 }), 'PreToolUse'))
}, 30_000)

test('[fail-closed] an untrusted bridge-uid cannot make the bridge look like another user', () => {
  // bridge-uid names another uid, but its owner is not the trusted one: who the bridge is cannot be told.
  expectBlocked(launch(fixture(CRASH, myUid + 1, { trustedOwnerUid: myUid + 7 }), 'PreToolUse'))
  writeFileSync(join(managedDir, BRIDGE_UID_FILE), 'garbage\n')
  expectBlocked(launch(join(managedDir, 'run'), 'PreToolUse'))
})

test('[fail-closed] a working bun passes through unchanged', () => {
  const ok = '#!/bin/sh\necho \'{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"x"}}\'\n'
  expect(launch(fixture(ok, myUid), 'PreToolUse')).toMatchObject({ code: 0, stdout: expect.stringContaining('"deny"') })
  const denied = '#!/bin/sh\necho reason >&2\nexit 2\n'
  expect(launch(fixture(denied, myUid), 'PreToolUse')).toMatchObject({ code: 2, stderr: 'reason\n' })
  expect(launch(fixture('#!/bin/sh\necho "{}"\n', myUid), 'Stop')).toMatchObject({ code: 0, stdout: '{}\n' })
})

test('[fail-closed] a crash of a non-PreToolUse event of the bridge user stays fail-open', () => {
  const result = launch(fixture(CRASH, myUid), 'Stop')
  expect(result.code).not.toBe(2)
})

test('[fail-closed] garbage stdin through the real launcher and bundle blocks PreToolUse', async () => {
  const staging = join(root, 'staging')
  const etc = join(root, 'etc-e2e')
  await stageManaged({ codexHome: join(root, '.codex'), configFile: join(root, 'x.json'), bun: process.execPath,
    main: join(import.meta.dir, '..', '..', '..', 'codex-hooks', 'src', 'main.ts') }, staging, etc)
  mkdirSync(join(etc, 'hooks'), { recursive: true })
  for (const name of ['codex-hooks.js', 'bun', 'bunfig.toml', 'run', BRIDGE_UID_FILE]) copyFileSync(join(staging, name), join(etc, 'hooks', name))
  chmodSync(join(etc, 'hooks', 'bun'), 0o755)
  chmodSync(join(etc, 'hooks', 'run'), 0o755)
  const result = launch(join(etc, 'hooks', 'run'), 'PreToolUse', 'not json at all')
  expect(result.code === 0 || result.code === 2).toBe(true)
  expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe('deny')
}, 30_000)

test('[fail-closed] garbage stdin of another user is a pure no-op in the entry', async () => {
  writeFileSync(join(managedDir, BRIDGE_UID_FILE), `${myUid + 1}\n`)
  chmodSync(join(managedDir, BRIDGE_UID_FILE), 0o644)
  const scopeOf = (env: Record<string, string | undefined>) => hookScope(env, myUid, () => true)
  expect(await runMain('PreToolUse', 'not json', { HOME: root, CODEX_HOOKS_MANAGED_DIR: managedDir }, noProcess, undefined, scopeOf))
    .toEqual({ stdout: '', code: 0 })
})

test('[fail-closed] a PreToolUse hook that overruns the entry deadline is denied with exit 2', async () => {
  const never = () => new Promise<string>(() => { /* never settles */ })
  const pre = await runMain('PreToolUse', '{}', { HOME: root }, noProcess, never, () => 'full', 50)
  expect(pre.code).toBe(2)
  expect(JSON.parse(pre.stdout).hookSpecificOutput.permissionDecision).toBe('deny')
  expect(pre.stderr).toBeTruthy()
  const stop = await runMain('Stop', '{}', { HOME: root }, noProcess, never, () => 'full', 50)
  expect(stop.code).toBe(0)
  expect(stop.stdout).toBe('{}')
  expect(await runMain('PreToolUse', '{}', { HOME: root }, noProcess, never, () => 'other', 50)).toEqual({ stdout: '', code: 0 })
})

test('[fail-closed] the managed TOML carries no onFailure field (Codex 0.172 has none) and keeps the timeouts', () => {
  const toml = managedToml('/etc/codex/hooks')
  expect(toml).not.toContain('onFailure')
  expect(toml.match(/timeout = 30/g)).toHaveLength(5)
})

test('[fail-closed] doctor accepts the managed TOML without onFailure and never claims it', () => {
  const etc = join(root, 'etc-codex')
  writeFileSync(join(etc, 'requirements.toml'), managedToml(managedDir))
  for (const name of ['codex-hooks.js', 'bun', 'bunfig.toml']) writeFileSync(join(managedDir, name), '')
  writeFileSync(join(managedDir, 'run'), launcherScript(managedDir))
  writeFileSync(join(managedDir, BRIDGE_UID_FILE), `${myUid}\n`)
  chmodSync(join(managedDir, BRIDGE_UID_FILE), 0o644)
  const owned = () => true
  const probe = () => ({ ok: true, why: 'ok' })
  const me = (uid: number) => uid === myUid
  expect(guardsActive(etc, owned, probe, me)).toEqual({ active: true, why: 'ok' })
  const check = managedCheck(etc, me, owned, probe)
  expect(check.status).toBe('ok')
  expect(check.message).not.toContain('onFailure')
  const source = readFileSync(join(import.meta.dir, '..', '..', '..', 'codex-hooks', 'src', 'install.ts'), 'utf8')
  expect(source).not.toContain('onFailure = block')
})
