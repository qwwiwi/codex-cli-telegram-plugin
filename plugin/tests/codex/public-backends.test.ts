import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { doctorPublicRoles, startPublicBackends } from '../../src/codex/public-backends.js'
import type { PreparedHome, PublicRole } from '../../src/codex/public-home.js'
import { NO_SHELL, PUBLIC_FEATURES_OFF } from '../../src/codex/public-profile.js'
import type { PublicProbe, PublicTurnProfile } from '../../src/codex/session.js'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

class FakePublicSession {
  readonly runs: string[] = []
  leak = false
  answer = NO_SHELL
  constructor(readonly role: PublicRole) {}
  async initialize(): Promise<void> {}
  async probePublicProfile(cwd: string): Promise<PublicProbe> {
    return {
      reply: { thread: { id: 'probe-' + this.role }, sandbox: { type: 'readOnly' }, approvalPolicy: 'never', cwd },
      mcp: { data: this.leak ? [{ name: 'gbrain', runtimeStatus: 'connected' }] : [], nextCursor: null },
      skills: { data: [{ cwd, errors: [], skills: [] }] },
      apps: { data: [], nextCursor: null },
      config: { config: { features: { ...Object.fromEntries(PUBLIC_FEATURES_OFF.map(name => [name, false])), hooks: true } } },
    }
  }
  async runPublic(text: string, profile: PublicTurnProfile) {
    this.runs.push(text)
    return { status: 'completed' as const, text: this.answer, threadId: this.role + '-' + this.runs.length, toolItems: 0, cwd: profile.cwd }
  }
  async stopPublic(): Promise<boolean> { return false }
}

function prepared(role: PublicRole): PreparedHome {
  return { role, home: '/state/codex-public/' + role, skills: [], mcp: [], webSearch: false }
}

function setup(leakRole?: PublicRole) {
  const root = mkdtempSync(join(tmpdir(), 'krot-public-backends-'))
  dirs.push(root)
  const sessions: FakePublicSession[] = []
  const exits = new Map<PublicRole, () => void>()
  const start = () => startPublicBackends({
    roles: ['member', 'guest'], prepare: prepared, probeCwd: join(root, '_probe'), stopping: () => false,
    createSession: (role, _home, onExit) => {
      const session = new FakePublicSession(role)
      session.leak = role === leakRole
      sessions.push(session)
      exits.set(role, onExit)
      return session
    },
  })
  return { root, sessions, exits, start }
}

test('S4 startup: a public role whose probe fails stops multi-user mode from starting', async () => {
  const { start } = setup('guest')
  await expect(start()).rejects.toThrow('Multi-user mode cannot start (guest)')
})

test('S4 startup: the router runs each role on that role\'s own public session, never another', async () => {
  const { start, sessions } = setup()
  const { router, roles } = await start()
  expect(roles.map(role => role.role)).toEqual(['member', 'guest'])
  const guest = await router.runPublic('hi', { cwd: '/p', instructions: 'x', role: 'guest' })
  expect(guest.threadId).toBe('guest-1')
  expect(sessions.find(session => session.role === 'guest')!.runs).toEqual(['hi'])
  expect(sessions.find(session => session.role === 'member')!.runs).toEqual([])
})

test('S4 doctor: a role whose probe fails is quarantined, gets no canary, and its messages are unavailable', async () => {
  const { start, sessions, root } = setup()
  const { router, roles } = await start()
  const guest = sessions.find(session => session.role === 'guest')!
  guest.leak = true
  const report = await doctorPublicRoles(roles, { probeCwd: join(root, '_probe'), canaryDir: join(root, '_canary'), canaryTimeoutMs: 1000 })
  expect(report.problems.map(problem => problem.text).join('\n')).toContain('gbrain')
  // No canary turn ran on the failed role; the member still got one.
  expect(guest.runs).toEqual([])
  expect(sessions.find(session => session.role === 'member')!.runs.length).toBe(1)
  expect(roles.find(role => role.role === 'guest')!.alive()).toBe(false)
  await expect(router.runPublic('hi', { cwd: '/p', instructions: 'x', role: 'guest' })).rejects.toThrow('not running')
  expect(roles.find(role => role.role === 'member')!.alive()).toBe(true)
})

test('S4 doctor: a failed canary quarantines the role too; an exited app-server is reported, not probed', async () => {
  const { start, sessions, exits, root } = setup()
  const { roles } = await start()
  sessions.find(session => session.role === 'member')!.answer = 'uid=1000(openclaw)'
  exits.get('guest')!()
  const report = await doctorPublicRoles(roles, { probeCwd: join(root, '_probe'), canaryDir: join(root, '_canary'), canaryTimeoutMs: 1000 })
  expect(roles.find(role => role.role === 'member')!.alive()).toBe(false)
  expect(report.problems.length).toBe(2)
  expect(sessions.find(session => session.role === 'guest')!.runs).toEqual([])
})
