// The managed pack in /etc/codex is host-wide: every Codex user on the host runs it. Only the
// bridge user (the uid recorded by the installer in <managedDir>/bridge-uid) gets the full pack;
// any other user gets the PreToolUse safety guard and nothing else.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runMain } from '../../../codex-hooks/src/entry.js'
import { launcherScript, stageManaged } from '../../../codex-hooks/src/install.js'
import { BRIDGE_UID_FILE, hookScope, MANAGED_DIR_ENV } from '../../../codex-hooks/src/scope.js'
import type { Runner } from '../../../codex-hooks/src/types.js'

const BRIDGE_UID = 1000
const OTHER_UID = 1001

let root = ''
let home = ''
let managedDir = ''
let server: ReturnType<typeof Bun.serve> | undefined
let requests = 0
let spawned: string[][] = []

// A runner that records every program the hook would start.
const recording: Runner = argv => { spawned.push([...argv]); return { code: 1, stdout: '' } }

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'codex-hooks-second-user-'))
  home = join(root, 'home')
  managedDir = join(root, 'etc-codex', 'hooks')
  mkdirSync(managedDir, { recursive: true })
  writeFileSync(join(managedDir, BRIDGE_UID_FILE), `${BRIDGE_UID}\n`)
  requests = 0
  spawned = []
  // A gbrain the user's own switchboard points at: the other user's hooks must never call it.
  server = Bun.serve({ port: 0, fetch: () => { requests += 1; return Response.json({ jsonrpc: '2.0', id: 1, result: {} }) } })
  const base = `http://127.0.0.1:${server.port}`
  mkdirSync(join(home, '.config', 'krotov-plugin'), { recursive: true })
  writeFileSync(join(home, '.config', 'krotov-plugin', 'codex-hooks.json'), JSON.stringify({
    agent: 'other-agent', gbrain: { urls: { swarm: `${base}/swarm`, tasks: `${base}/tasks`, recall: `${base}/recall` } },
  }))
  // A Codex home that the session check would complain about (no model, no multi_agent_v2, no AGENTS.md).
  mkdirSync(join(home, '.codex'))
  writeFileSync(join(home, '.codex', 'config.toml'), 'approval_policy = "on-request"\n')
})
afterEach(() => { server?.stop(true); server = undefined; rmSync(root, { recursive: true, force: true }) })

const env = () => ({ HOME: home, CODEX_HOME: join(home, '.codex'), [MANAGED_DIR_ENV]: managedDir })
const asUser = (uid: number) => (scopeEnv: Record<string, string | undefined>) => hookScope(scopeEnv, uid, () => true)

const base = () => ({ session_id: 's', turn_id: 't', cwd: home })
const inputs: Record<string, string> = {
  SessionStart: JSON.stringify({ ...base(), hook_event_name: 'SessionStart', source: 'startup' }),
  UserPromptSubmit: JSON.stringify({ ...base(), hook_event_name: 'UserPromptSubmit', prompt: 'Reply with OK. Сделай три вещи: раз, два и три, и потом проверь всё.' }),
  PostToolUse: JSON.stringify({ ...base(), hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'cat token.txt' },
    tool_response: { output: 'ghp_0123456789abcdefghijklmnopqrstuvwxyzAB' } }),
  Stop: JSON.stringify({ ...base(), hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'Готово, всё сделал.' }),
}
const pre = (command: string) => JSON.stringify({ ...base(), hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } })

test('[second-user]another user gets empty output, exit 0, no process, no network and no files for SessionStart, UserPromptSubmit, PostToolUse and Stop', async () => {
  const before = readdirSync(home, { recursive: true }).sort()
  for (const [event, stdin] of Object.entries(inputs)) {
    expect({ event, result: await runMain(event, stdin, env(), recording, undefined, asUser(OTHER_UID)) }).toEqual({ event, result: { stdout: '', code: 0 } })
  }
  expect(spawned).toEqual([])
  expect(requests).toBe(0)
  expect(readdirSync(home, { recursive: true }).sort()).toEqual(before)
})

test('[second-user]another user keeps the fail-closed PreToolUse safety guard with a neutral reason', async () => {
  for (const command of ['rm -rf /', 'rm -rf ~', 'git push --force origin main', 'sudo ls']) {
    const result = await runMain('PreToolUse', pre(command), env(), recording, undefined, asUser(OTHER_UID))
    const output = JSON.parse(result.stdout) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } }
    expect({ command, decision: output.hookSpecificOutput.permissionDecision }).toEqual({ command, decision: 'deny' })
    expect(output.hookSpecificOutput.permissionDecisionReason).not.toMatch(/Вожд|(?<![а-яё])мост|(?<![а-яё])бот(?![а-яё])|doctor|Telegram|телеграм|gbrain|bridge/i)
  }
  expect(JSON.parse((await runMain('PreToolUse', pre('ls'), env(), recording, undefined, asUser(OTHER_UID))).stdout)).toEqual({})
  // Unreadable input still fails closed.
  const unreadable = JSON.parse((await runMain('PreToolUse', 'not json', env(), recording, undefined, asUser(OTHER_UID))).stdout)
  expect(unreadable.hookSpecificOutput.permissionDecision).toBe('deny')
  expect(requests).toBe(0)
})

test('[second-user]another user does not get the bridge workflow guards (git gate, main-branch reminder)', async () => {
  // The git gate denies a push without the canonical form for the bridge; another user's push is not its business.
  const push = await runMain('PreToolUse', pre('git push'), env(), recording, undefined, asUser(OTHER_UID))
  expect(JSON.parse(push.stdout)).toEqual({})
})

test('[second-user]the bridge user keeps the full pack: the session check still reports its problems', async () => {
  const result = await runMain('SessionStart', inputs.SessionStart ?? '', env(), recording, undefined, asUser(BRIDGE_UID))
  const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext as string
  expect(context).toContain('multi_agent_v2')
  expect(context).toContain('/doctor')
})

test('[second-user]the scope is full only for the recorded uid of a root-owned, safe bridge-uid file', () => {
  const managed = { [MANAGED_DIR_ENV]: managedDir }
  expect(hookScope(managed, BRIDGE_UID, () => true)).toBe('full')
  expect(hookScope(managed, OTHER_UID, () => true)).toBe('safety')
  // A file the users could have written proves nothing.
  expect(hookScope(managed, BRIDGE_UID, () => false)).toBe('safety')
  expect(hookScope(managed, BRIDGE_UID, path => path !== managedDir)).toBe('safety')
  writeFileSync(join(managedDir, BRIDGE_UID_FILE), 'bridge\n')
  expect(hookScope(managed, BRIDGE_UID, () => true)).toBe('safety')
  rmSync(join(managedDir, BRIDGE_UID_FILE))
  expect(hookScope(managed, BRIDGE_UID, () => true)).toBe('safety')
  expect(hookScope(managed, undefined, () => true)).toBe('safety')
  // A user-level install (hooks.json of the installing user) has no managed dir: the full pack.
  expect(hookScope({}, OTHER_UID, () => false)).toBe('full')
})

test('[second-user]the installer records its own uid in bridge-uid and the launcher names the managed dir', async () => {
  const staging = join(root, 'staging')
  const etc = join(root, 'etc-stage')
  const staged = await stageManaged({ codexHome: join(home, '.codex'), configFile: join(root, 'x.json'), bun: process.execPath,
    main: join(import.meta.dir, '..', '..', '..', 'codex-hooks', 'src', 'main.ts') }, staging, etc)
  expect(readFileSync(join(staging, BRIDGE_UID_FILE), 'utf8')).toBe(`${process.getuid?.()}\n`)
  expect(staged.command).toContain(`-m 0644 '${join(staging, BRIDGE_UID_FILE)}' '${etc}/hooks/${BRIDGE_UID_FILE}'`)
  expect(launcherScript(`${etc}/hooks`)).toContain(`${MANAGED_DIR_ENV}='${etc}/hooks'`)
})

test('[second-user]end to end through the installed launcher: a user whose bridge-uid is not trusted gets only the guard', async () => {
  const staging = join(root, 'staging')
  const etc = join(root, 'etc-e2e')
  await stageManaged({ codexHome: join(home, '.codex'), configFile: join(root, 'x.json'), bun: process.execPath,
    main: join(import.meta.dir, '..', '..', '..', 'codex-hooks', 'src', 'main.ts') }, staging, etc)
  mkdirSync(join(etc, 'hooks'), { recursive: true })
  for (const name of ['codex-hooks.js', 'bun', 'bunfig.toml', 'run', BRIDGE_UID_FILE]) copyFileSync(join(staging, name), join(etc, 'hooks', name))
  chmodSync(join(etc, 'hooks', 'bun'), 0o755)
  chmodSync(join(etc, 'hooks', 'run'), 0o755)
  // The test files are not root-owned, so even this uid is not the bridge user here.
  const launch = (event: string, stdin: string) => Bun.spawnSync([join(etc, 'hooks', 'run'), event], {
    cwd: root, env: { HOME: home, CODEX_HOME: join(home, '.codex') }, stdin: Buffer.from(stdin), stdout: 'pipe', stderr: 'pipe',
  })
  for (const [event, stdin] of Object.entries(inputs)) {
    const result = launch(event, stdin)
    expect({ event, code: result.exitCode, stdout: result.stdout.toString() }).toEqual({ event, code: 0, stdout: '' })
  }
  const deny = launch('PreToolUse', pre('rm -rf /'))
  expect(JSON.parse(deny.stdout.toString()).hookSpecificOutput.permissionDecision).toBe('deny')
  expect(requests).toBe(0)
}, 30_000)
