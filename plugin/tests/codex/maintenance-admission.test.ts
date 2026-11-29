// S9: while /restart or /update holds the maintenance reservation, no new Codex turn starts:
// not a compaction (/compact, /cc compact, the HUD button) and not a parallel side turn.
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { SideRegistry, parallelSettings, routeWhileBusy } from '../../src/codex/parallel.js'
import type { UpdateCheck } from '../../src/codex/self-update.js'
import { TurnAdmission } from '../../src/codex/turn-admission.js'
import { UpdateCommands } from '../../src/codex/update-commands.js'

// Bind the production server code like server-side-brain.test.ts, without starting a Telegram poller.
const server = readFileSync(join(import.meta.dir, '../../src/codex/server.ts'), 'utf8')
function section(start: string, end: string): string {
  const from = server.indexOf(start)
  const to = server.indexOf(end, from + start.length)
  if (from < 0 || to < 0) throw new Error('Could not locate server code: ' + start)
  return server.slice(from, to)
}

interface Bound {
  compact: () => Promise<void>
  launchSide: (message: { message_id: number }, reuse: string | undefined, provenance: { origin: string }) => boolean
}

function isBound(value: unknown): value is Bound {
  return typeof value === 'object' && value !== null && 'compact' in value && typeof value.compact === 'function' &&
    'launchSide' in value && typeof value.launchSide === 'function'
}

function bind(maintenance: boolean) {
  const sent: string[] = []
  const events: string[] = []
  const admission = new TurnAdmission({ running: () => false, maintenance: () => maintenance })
  const deps = {
    admission,
    send: async (text: string) => { sent.push(text) },
    codex: {
      isRunning: false, status: { hasThread: true },
      compact: () => { events.push('codex.compact'); return Promise.resolve('completed') },
    },
    work: { begin: () => { events.push('work.begin') }, finish: () => undefined },
    inbox: { beginSide: () => { events.push('inbox.beginSide'); return 'accepted' } },
  }
  const bound: unknown = new Function('deps', new Bun.Transpiler({ loader: 'ts' }).transformSync(`
    const { admission, send, codex, work, inbox } = deps
    let task = undefined
    const stopping = false, memory = undefined, brain = { enabled: true }, hudReady = false
    const hudAnchor = { refresh: () => {} }, finishMirror = () => {}, startNext = () => {}
    ${section('    async function compact(): Promise<void> {', '    function cancelPendingBridgeRestart()')}
    ${section('    function launchSide(', '      if (hudReady) hudAnchor.ownerMessage()')}
      return true
    }
    return { compact, launchSide }
  `))(deps)
  if (!isBound(bound)) throw new Error('Could not bind the server code')
  return { ...bound, sent, events }
}

test('[S9] /compact under the maintenance reservation starts no Codex turn and answers «обновляюсь»', async () => {
  const server = bind(true)
  await server.compact()
  expect(server.events).toEqual([])
  expect(server.sent).toHaveLength(1)
  expect(server.sent[0]).toContain('обновляюсь')
})

test('[S9] /compact outside maintenance still compacts the thread', async () => {
  const server = bind(false)
  await server.compact()
  expect(server.events).toEqual(['work.begin', 'codex.compact'])
})

test('[S9] a parallel side turn is not launched under the maintenance reservation: the message waits in the inbox', () => {
  const blocked = bind(true)
  expect(blocked.launchSide({ message_id: 5 }, undefined, { origin: 'owner' })).toBe(false)
  expect(blocked.events).toEqual([])
  const open = bind(false)
  expect(open.launchSide({ message_id: 5 }, undefined, { origin: 'owner' })).toBe(true)
  expect(open.events).toEqual(['inbox.beginSide'])
})

// N1: a side that ends while /update check holds the reservation frees its slot, but the main thread is still busy,
// so startNext returns on `busy`. Releasing the reservation must still hand the free slots to the waiting messages.
function bindRelease(maxParallel: number, waiting: readonly { message_id: number; text: string }[]) {
  const launched: number[] = []
  const sides = new SideRegistry()
  const queued = waiting.slice()
  let release!: (plan: UpdateCheck) => void
  const updateCommands = new UpdateCommands({
    send: async () => undefined, acknowledge: async () => undefined, busy: () => true, turnActive: () => true,
    sleep: async () => undefined, restart: () => { throw new Error('No restart in this test') },
    selfUpdate: {
      check: () => new Promise<UpdateCheck>(resolve => { release = resolve }),
      apply: () => { throw new Error('No apply in this test') }, rollback: () => { throw new Error('No rollback') },
    },
    codexUpdate: undefined,
    // The production wiring, bound below.
    onIdle: () => onIdle(),
  })
  // The main turn keeps running the whole time.
  const admission = new TurnAdmission({ running: () => true, maintenance: () => updateCommands.maintenance() })
  const deps = {
    admission, sides, routeWhileBusy,
    parallel: parallelSettings({ KROT_CODEX_PARALLEL: '1', KROT_CODEX_MAX_PARALLEL: String(maxParallel) }),
    codex: { isRunning: true, sideRunning: 0 },
    inbox: {
      get queuedSideMessages() { return queued.slice() },
      shouldQueueForward: () => false,
      provenance: () => ({ origin: 'owner' }),
    },
    launchSide: (message: { message_id: number; text: string }) => {
      queued.splice(queued.indexOf(message), 1)
      sides.begin(message.message_id, message.text)
      launched.push(message.message_id)
      return true
    },
  }
  const bound: unknown = new Function('deps', new Bun.Transpiler({ loader: 'ts' }).transformSync(`
    const { admission, sides, routeWhileBusy, parallel, codex, inbox, launchSide } = deps
    const stopping = false, stopEpoch = 0, task = true, goalActive = false, hudReady = false, selfRestartEnabled = false
    const resetting = false, recoveringInbox = false, recoveringGoal = false, deliveringGoal = false
    const approvals = undefined, hudAnchor = { refresh: () => {} }, bridgeRestart = { check: async () => {} }
    const queueNotices = { pickedUp: async () => {} }, warnError = error => { throw error }
    ${section('    function startQueuedSides(): boolean {', '    // Starts a side turn for one message')}
    ${section('    function startNext(): void {', '      try { restartHandoff?.recover(inbox) }')}
      throw new Error('The main thread is busy: startNext must not claim a message')
    }
    const onIdle = ${section('      onIdle: ', '\n      restart: plannedRestart').slice('      onIdle: '.length).replace(/,\s*$/u, '')}
    return { onIdle, sideDone }
  `))(deps)
  if (typeof bound !== 'object' || bound === null || !('onIdle' in bound) || typeof bound.onIdle !== 'function' ||
    !('sideDone' in bound) || typeof bound.sideDone !== 'function') throw new Error('Could not bind the server code')
  const onIdle = bound.onIdle as () => void
  const sideDone = bound.sideDone as (epoch: number) => void
  return { updateCommands, sides, launched, sideDone, release: (plan: UpdateCheck) => release(plan) }
}

test('[R03] a side that ends during /update check frees slots the waiting messages take once maintenance ends', async () => {
  const waiting = [{ message_id: 5, text: 'Independent question one' }, { message_id: 6, text: 'Independent question two' }]
  const server = bindRelease(3, waiting)
  server.sides.begin(4, 'Running side')
  const check = server.updateCommands.handle('update', 'check', 9)
  expect(server.updateCommands.maintenance()).toBe(true)
  // The running side ends under the reservation: its slot frees, nothing may start yet.
  server.sides.end(4)
  server.sideDone(0)
  expect(server.launched).toEqual([])
  server.release({ kind: 'current', head: 'abcdef0123456789' })
  await check
  expect(server.updateCommands.maintenance()).toBe(false)
  expect(server.launched).toEqual([5, 6])
  expect(server.sides.size).toBe(2)
})
