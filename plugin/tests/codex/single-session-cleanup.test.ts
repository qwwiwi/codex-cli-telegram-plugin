import { expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// Single session S5 (docs/design/single-session.md): one Codex thread per chat. The side-thread path, the side
// reply, the forward guard and its startup proof are gone; recovery of side state saved by an older release and
// the guest log of old forward threads stay.

const src = join(import.meta.dir, '../../src/codex')
const read = (name: string) => readFileSync(join(src, name), 'utf8')

test('S5: the side-thread modules and the startup forward proof are deleted', () => {
  for (const name of ['parallel.ts', 'side-reply.ts', 'side-status.ts', 'side-delivery.ts', 'forward-guard.ts']) {
    expect({ name, exists: existsSync(join(src, name)) }).toEqual({ name, exists: false })
  }
  const server = read('server.ts')
  for (const gone of ['launchSide', 'startQueuedSides', 'runSide', 'stopSide', 'sideRunning', 'KROT_CODEX_PARALLEL',
    'forwardGuard', 'Forward discussions are off', 'SideRegistry', 'sideCards', 'sideDeliveries']) {
    expect({ gone, found: server.includes(gone) }).toEqual({ gone, found: false })
  }
})

test('S5: the session opens no side thread any more; old guest (forward) thread ids keep their guest role', () => {
  const session = read('session.ts')
  for (const gone of ['runSide', 'openSideThread', 'forkMainThread', 'stopSide', 'sideRunning', 'agentSideThreads']) {
    expect({ gone, found: session.includes(gone) }).toEqual({ gone, found: false })
  }
  expect(session).toContain('isForwardThread')
  // The persisted guest log is still read (inbox.ts) so an old forward thread never becomes the owner's.
  expect(read('guest-store.ts')).toContain("'codex-guests.log'")
  expect(read('inbox.ts')).toContain('GuestStore')
  expect(read('server.ts')).toContain('guestThread: id => inbox.isGuestThread(id)')
})

test('S5: no source file reads KROT_CODEX_PARALLEL; the public lane keeps its own concurrency setting', () => {
  const files = readdirSync(src).filter(name => name.endsWith('.ts'))
  for (const name of files) {
    expect({ name, found: read(name).includes('KROT_CODEX_PARALLEL=') || read(name).includes("KROT_CODEX_PARALLEL'") })
      .toEqual({ name, found: false })
  }
})
