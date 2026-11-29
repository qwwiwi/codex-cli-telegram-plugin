import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { startExternalTasks } from '../../src/codex/external.js'
import { ForwardGuard } from '../../src/codex/forward-guard.js'
import { HookDenials } from '../../src/codex/multiuser-readiness.js'
import { ownerPermissionHookCommand } from '../../src/codex/public-home.js'
import { bridgeThreadRole } from '../../src/codex/thread-role.js'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const hookScript = join(import.meta.dir, '..', '..', 'scripts', 'codex-permission-hook.ts')
const token = 'f'.repeat(40)

/** A CODEX_HOME with the hook fixture files; `hookLine` gets the folder and becomes its PreToolUse command. */
function codexHome(hookLine: (dir: string) => string | undefined): string {
  const dir = mkdtempSync(join(tmpdir(), 'krot-forward-guard-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'policy.yaml'), 'version: 1\ndefault_tier: allow\n')
  writeFileSync(join(dir, 'token'), token + '\n')
  writeFileSync(join(dir, 'wrong-token'), 'w'.repeat(40) + '\n')
  const line = hookLine(dir)
  if (line !== undefined) {
    writeFileSync(join(dir, 'config.toml'),
      '[[hooks.PreToolUse]]\nmatcher = "*"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ' + JSON.stringify(line) + '\n')
  }
  return dir
}

test('item 1: the owner hook command is found with or without --thread-role, a YAML-only command is refused', () => {
  const plain = '/opt/bun /opt/krot/codex-permission-hook.js /opt/p.yaml 8092 /opt/t main'
  expect(ownerPermissionHookCommand(codexHome(() => plain))).toBe(plain)
  const flagged = '/opt/bun /opt/krot/codex-permission-hook.js /opt/p.yaml 8092 /opt/t --thread-role'
  expect(ownerPermissionHookCommand(codexHome(() => flagged))).toBe(flagged)
  expect(() => ownerPermissionHookCommand(codexHome(() => '/opt/bun /opt/krot/codex-permission-hook.js /opt/p.yaml'))).toThrow()
  expect(() => ownerPermissionHookCommand(codexHome(() => undefined))).toThrow()
  // Codex would not call a hook matched to Bash only for an MCP tool, nor any hook with hooks switched off.
  const narrow = codexHome(() => undefined)
  writeFileSync(join(narrow, 'config.toml'), '[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\n' +
    'type = "command"\ncommand = ' + JSON.stringify(plain) + '\n')
  expect(() => ownerPermissionHookCommand(narrow)).toThrow()
  const off = codexHome(() => plain)
  writeFileSync(join(off, 'config.toml'), '[features]\nhooks = false\n\n' + readFileSync(join(off, 'config.toml'), 'utf8'))
  expect(() => ownerPermissionHookCommand(off)).toThrow()
})

/** Runs the startup forward proof against a real thread-role endpoint; `hookLine` gets the fixture folder and the port. */
async function prove(hookLine: (dir: string, port: number) => string | undefined): Promise<ForwardGuard> {
  const denials = new HookDenials()
  const guard = new ForwardGuard()
  const server = await startExternalTasks(0, 'tasks-only', '123', () => { throw Error('Unexpected queued task') }, {
    token, request: async () => 'decline', onDenied: id => denials.record(id), multiuser: false,
    threadRole: id => bridgeThreadRole(id, { guest: thread => guard.isProofThread(thread), session: undefined, stopping: false }),
  })
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('Missing local address')
    const home = codexHome(dir => hookLine(dir, address.port))
    expect(guard.problem).toContain('проверка')
    await guard.prove({ codexHome: home, rootRelay: false, bun: process.execPath, denials, timeoutMs: 20_000 })
    return guard
  } finally {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections?.() })
  }
}

const command = (dir: string, port: number | string, tokenName = 'token') =>
  ['/usr/bin/bun', hookScript, join(dir, 'policy.yaml'), String(port), join(dir, tokenName), 'main'].join(' ')

test('item 1: forward discussions open only after the owner hook denied a guest proof call through this bridge', async () => {
  const guard = await prove((dir, port) => command(dir, port))
  expect(guard.problem).toBeUndefined()
  expect(guard.reason).toBeUndefined()
})

test('958 tail: root-relay forwards stay off even if the bridge-local hook proof passes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'krot-relay-forward-'))
  dirs.push(dir)
  const script = join(dir, 'codex-permission-hook.ts')
  writeFileSync(script, 'console.log(JSON.stringify({ hookSpecificOutput: { permissionDecision: "deny" } }))')
  writeFileSync(join(dir, 'hooks.json'), JSON.stringify({
    hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command:
      ['/usr/bin/bun', script, '/fixture/policy.yaml', '8092', '/fixture/token'].join(' ') }] }] },
  }))
  const direct = new ForwardGuard()
  const proxied = new ForwardGuard()
  const denials = new HookDenials()
  denials.seen = id => direct.isProofThread(id) || proxied.isProofThread(id)
  const input = { codexHome: dir, bun: process.execPath, denials, timeoutMs: 5_000 }
  await direct.prove({ ...input, rootRelay: false })
  expect(direct.problem).toBeUndefined()
  const relayInput = { ...input, rootRelay: true }
  await proxied.prove(relayInput)
  expect(proxied.problem).toBeDefined()
  expect(proxied.reason).toContain('root relay')
})

test('item 1: a hook that never reaches this bridge, a YAML-only hook or no hook keeps forward discussions off', async () => {
  expect((await prove((dir, port) => command(dir, port, 'wrong-token'))).reason).toBeDefined()
  expect((await prove(dir => command(dir, 9))).reason).toBeDefined()
  expect((await prove(dir => '/usr/bin/bun ' + hookScript + ' ' + join(dir, 'policy.yaml'))).reason).toBeDefined()
  const none = await prove(() => undefined)
  expect(none.reason).toBeDefined()
  expect(none.problem).toContain('выключено')
})
