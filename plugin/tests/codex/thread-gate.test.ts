import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  gateRecord, hookRole, initialGate, isBusy, reduce, steerTarget, canReplace,
  type GateEffect, type GateEvent, type GateState,
} from '../../src/codex/thread-gate.js'
import { ThreadGateStore, threadGatePath } from '../../src/codex/thread-gate-store.js'

// The turn gate without mode switching (owner decision, turn-roles.md 0): admission, turn binding, roles, /goal.

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function step(state: GateState, ...events: GateEvent[]): { state: GateState; effects: GateEffect[] } {
  const effects: GateEffect[] = []
  for (const event of events) {
    const next = reduce(state, event)
    state = next.state
    effects.push(...next.effects)
  }
  return { state, effects }
}

const types = (effects: GateEffect[]) => effects.map(effect => effect.type)
const idle = () => initialGate('main', 'idle')
const readIdle: GateEvent = { type: 'readOk', status: 'idle' }
const goalOn = (): GateState => step(idle(), { type: 'requestGoal', status: 'active', token: 3 }, { type: 'goalSetOk', token: 3 }).state

/** An untrusted (or owner) turn started and bound with id `u1` (or the given id). */
function running(role: 'owner' | 'untrusted' = 'untrusted', id = 'u1', state = idle()): GateState {
  return step(state, { type: 'requestStart', role, source: role === 'owner' ? 'owner' : 'forward', token: 1 }, readIdle,
    { type: 'startOk', token: 1, turnId: id }).state
}

test('T01 connect reads the thread; the unverified thread is nobody\'s owner thread yet', () => {
  const { state, effects } = step(initialGate('main', 'unverified'), { type: 'connect' })
  expect(state.phase).toBe('verifying')
  expect(effects).toEqual([{ type: 'sendRead', purpose: 'verify' }])
  expect(hookRole(state)).toBe('agent')
})

test('T02/T03 a verified idle thread becomes idle and drains the queue, whatever turn the record named', () => {
  const { state, effects } = step(initialGate('main', 'unverified'), { type: 'connect' }, readIdle)
  expect(state.phase).toBe('idle')
  expect(types(effects)).toEqual(['sendRead', 'persist', 'admissible'])
  expect(hookRole(state)).toBe('owner')
  for (const turn of [{ role: 'owner', source: 'owner', id: 'o1' }, { role: 'untrusted', source: 'forward' }] as const) {
    const recorded = step(initialGate('main', 'unverified', turn), { type: 'connect' }, { type: 'readOk', status: 'notLoaded' })
    expect(recorded.state.turn).toBeUndefined()
    expect(recorded.state.phase).toBe('idle')
    expect(recorded.effects).toContainEqual({ type: 'persist', record: { v: 1, thread: 'main' } })
    expect(types(recorded.effects)).toContain('admissible')
  }
})

test('T04 an active thread binds the in-progress turn with the recorded role; without a record it is untrusted', () => {
  const active: GateEvent = { type: 'readOk', status: 'active', head: { id: 'u1', status: 'inProgress' } }
  const recorded = step(initialGate('main', 'unverified', { role: 'untrusted', source: 'forward' }), { type: 'connect' }, active)
  expect(recorded.state.phase).toBe('running')
  expect(recorded.state.turn).toMatchObject({ role: 'untrusted', source: 'forward', id: 'u1' })
  const owner = step(initialGate('main', 'unverified', { role: 'owner', source: 'owner', id: 'u1' }), { type: 'connect' }, active)
  expect(owner.state.turn).toMatchObject({ role: 'owner', id: 'u1' })
  expect(hookRole(owner.state)).toBe('owner')
  const none = step(initialGate('main', 'unverified'), { type: 'connect' }, active)
  expect(none.state.turn).toMatchObject({ role: 'untrusted', source: 'unknown', id: 'u1' })
  expect(hookRole(none.state)).toBe('agent')
  // A record naming another turn does not lend its role.
  const other = step(initialGate('main', 'unverified', { role: 'owner', source: 'owner', id: 'o0' }), { type: 'connect' }, active)
  expect(other.state.turn).toMatchObject({ role: 'untrusted', id: 'u1' })
})

test('T05 an unreadable or inconsistent thread stays unverified and admits nothing', () => {
  const start = step(initialGate('main', 'unverified'), { type: 'connect' }).state
  for (const event of [{ type: 'readFailed' }, { type: 'readOk', status: 'systemError' },
    { type: 'readOk', status: 'active', head: { id: 'x', status: 'completed' } },
    { type: 'readOk', status: 'active' }] as GateEvent[]) {
    const { state, effects } = step(start, event)
    expect(state.phase).toBe('unverified')
    expect(types(effects)).toEqual(['warn', 'scheduleVerify'])
    expect(isBusy(state)).toBe(true)
    expect(step(state, { type: 'requestStart', role: 'owner', source: 'owner', token: 9 }).effects)
      .toEqual([{ type: 'refuse', token: 9, reason: 'unverified' }])
  }
  // T06: a retry reads again; the third failure alerts the owner once.
  let state = start
  const all: GateEffect[] = []
  for (let i = 0; i < 4; i++) {
    const next = step(state, { type: 'readFailed' }, { type: 'retryVerify' })
    state = next.state
    all.push(...next.effects)
  }
  expect(state.phase).toBe('verifying')
  expect(all.filter(effect => effect.type === 'alertOwner')).toEqual([{ type: 'alertOwner', code: 'thread-unverified' }])
})

test('T07 a start in idle reads the thread before turn/start', () => {
  const { state, effects } = step(idle(), { type: 'requestStart', role: 'untrusted', source: 'forward', token: 1 })
  expect(state.phase).toBe('preflight')
  expect(effects).toEqual([{ type: 'sendRead', purpose: 'preflight' }])
  expect(hookRole(state)).toBe('agent')
})

test('T08 an idle preflight persists the record, then sends turn/start', () => {
  const { state, effects } = step(idle(), { type: 'requestStart', role: 'untrusted', source: 'forward', token: 1 }, readIdle)
  expect(state.phase).toBe('starting')
  expect(effects.slice(1)).toEqual([
    { type: 'persist', record: { v: 1, thread: 'main', turn: { role: 'untrusted', source: 'forward' } } },
    { type: 'sendTurnStart', token: 1, role: 'untrusted' },
  ])
  const owner = step(idle(), { type: 'requestStart', role: 'owner', source: 'owner', token: 2 }, readIdle)
  expect(owner.effects.at(-1)).toEqual({ type: 'sendTurnStart', token: 2, role: 'owner' })
})

test('T09 a preflight that sees a turn refuses the start and sends no turn/start', () => {
  for (const events of [
    [{ type: 'readOk', status: 'active' }],
    [{ type: 'readFailed' }],
    [{ type: 'turnStarted', id: 'g1' }, readIdle],
  ] as GateEvent[][]) {
    const { state, effects } = step(idle(), { type: 'requestStart', role: 'untrusted', source: 'forward', token: 1 }, ...events)
    expect(state.phase).toBe('unverified')
    expect(state.turn).toBeUndefined()
    expect(effects).toContainEqual({ type: 'refuse', token: 1, reason: 'thread-not-idle' })
    expect(effects).toContainEqual({ type: 'scheduleVerify', now: true })
    expect(types(effects)).not.toContain('sendTurnStart')
  }
})

test('T10 the turn id comes from the turn/start response', () => {
  const { state, effects } = step(idle(), { type: 'requestStart', role: 'untrusted', source: 'forward', token: 1 }, readIdle,
    { type: 'turnStarted', id: 'u1' }, { type: 'startOk', token: 1, turnId: 'u1' })
  expect(state.phase).toBe('running')
  expect(state.turn).toMatchObject({ id: 'u1', role: 'untrusted' })
  expect(effects).toContainEqual({ type: 'bound', token: 1, turnId: 'u1' })
  expect(gateRecord(state).turn).toEqual({ role: 'untrusted', source: 'forward', id: 'u1' })
})

test('T11 a turn that completed before its response is settled once the response binds it', () => {
  const { state, effects } = step(idle(), { type: 'requestStart', role: 'untrusted', source: 'forward', token: 1 }, readIdle,
    { type: 'turnStarted', id: 'u1' }, { type: 'turnCompleted', id: 'u1', status: 'completed' },
    { type: 'startOk', token: 1, turnId: 'u1' })
  expect(effects).toContainEqual({ type: 'bound', token: 1, turnId: 'u1' })
  expect(effects).toContainEqual({ type: 'settle', token: 1, status: 'completed' })
  expect(state.phase).toBe('idle')
  expect(types(effects)).toContain('admissible')
})

test('T12 a response carrying an id seen before the send is a collision: interrupt, alert, untrusted', () => {
  // An owner turn ran as o1; Codex still runs it when an owner start is answered with o1.
  const base = step(idle(), { type: 'requestStart', role: 'owner', source: 'owner', token: 1 }, readIdle,
    { type: 'startOk', token: 1, turnId: 'o1' }, { type: 'turnCompleted', id: 'o1', status: 'completed' }).state
  const { state, effects } = step(base, { type: 'requestStart', role: 'owner', source: 'owner', token: 2 }, readIdle,
    { type: 'startOk', token: 2, turnId: 'o1' })
  expect(state.turn).toMatchObject({ id: 'o1', role: 'untrusted', collision: true })
  expect(effects).toContainEqual({ type: 'sendInterrupt', turnId: 'o1' })
  expect(effects).toContainEqual({ type: 'alertOwner', code: 'turn-collision' })
  expect(hookRole(state)).toBe('agent')
  expect(steerTarget(state)).toBeUndefined()
  const done = step(state, { type: 'turnCompleted', id: 'o1', status: 'completed' })
  expect(done.effects).toContainEqual({ type: 'settle', token: 2, status: 'interrupted' })
  expect(done.state.phase).toBe('idle')
})

test('T13 a response without a turn id binds only a turn seen starting after the send', () => {
  const sent = () => step(idle(), { type: 'requestStart', role: 'owner', source: 'owner', token: 1 }, readIdle).state
  // The one new turn seen before the response is the start's own.
  const seen = step(sent(), { type: 'turnStarted', id: 'mine' }, { type: 'startMalformed', token: 1 })
  expect(seen.state.turn).toMatchObject({ id: 'mine', role: 'owner', token: 1 })
  expect(seen.effects).toContainEqual({ type: 'bound', token: 1, turnId: 'mine' })
  // Nothing seen: Codex's read decides.
  const unseen = step(sent(), { type: 'startMalformed', token: 1 })
  expect(unseen.state.phase).toBe('verifying')
  expect(unseen.effects.at(-1)).toEqual({ type: 'sendRead', purpose: 'verify' })
  expect(hookRole(unseen.state)).toBe('agent')
  // Review (thread-gate.ts:360): a head the start never saw starting is not its turn: the request fails, the head
  // is tracked on its own as nobody's owner turn.
  const other = step(unseen.state, { type: 'readOk', status: 'active', head: { id: 'x9', status: 'inProgress' } })
  expect(other.effects).toContainEqual({ type: 'settle', token: 1, status: 'failed' })
  expect(other.effects).toContainEqual({ type: 'warn', code: 'unbound-start' })
  expect(types(other.effects)).not.toContain('bound')
  expect(other.state.turn).toMatchObject({ id: 'x9', role: 'untrusted', source: 'unknown' })
  expect(other.state.turn?.token).toBeUndefined()
  expect(steerTarget(other.state)).toBeUndefined()
  // A turn that started during the read and is the head is the start's own.
  const late = step(unseen.state, { type: 'turnStarted', id: 'mine' },
    { type: 'readOk', status: 'active', head: { id: 'mine', status: 'inProgress' } })
  expect(late.effects).toContainEqual({ type: 'bound', token: 1, turnId: 'mine' })
  expect(late.state.turn).toMatchObject({ id: 'mine', role: 'owner', token: 1 })
  // Two new turns: no guessing, the head is not the request's.
  const two = step(unseen.state, { type: 'turnStarted', id: 'a' }, { type: 'turnStarted', id: 'b' },
    { type: 'readOk', status: 'active', head: { id: 'a', status: 'inProgress' } })
  expect(two.effects).toContainEqual({ type: 'settle', token: 1, status: 'failed' })
  // An idle thread: the start ran nothing the gate can deliver.
  const none = step(unseen.state, readIdle)
  expect(none.effects).toContainEqual({ type: 'settle', token: 1, status: 'failed' })
  expect(none.state.phase).toBe('idle')
})

test('review: a start without an id whose own turn ends during the verify read settles with that result, never stuck', () => {
  const unseen = () => step(idle(), { type: 'requestStart', role: 'owner', source: 'owner', token: 1 }, readIdle,
    { type: 'startMalformed', token: 1 }).state
  // The read was answered with the turn still running, but its completion arrived before the answer.
  const active = step(unseen(), { type: 'turnStarted', id: 'mine' }, { type: 'turnCompleted', id: 'mine', status: 'completed' },
    { type: 'readOk', status: 'active', head: { id: 'mine', status: 'inProgress' } })
  expect(active.effects).toContainEqual({ type: 'bound', token: 1, turnId: 'mine' })
  expect(active.effects).toContainEqual({ type: 'settle', token: 1, status: 'completed' })
  expect(active.state.phase).toBe('idle')
  expect(active.state.turn).toBeUndefined()
  // The read says idle: the one fresh turn that completed is the start's own, with its result.
  const idleRead = step(unseen(), { type: 'turnStarted', id: 'mine' }, { type: 'turnCompleted', id: 'mine', status: 'completed' }, readIdle)
  expect(idleRead.effects).toContainEqual({ type: 'settle', token: 1, status: 'completed' })
  expect(idleRead.state.phase).toBe('idle')
  // A failed read leaves the thread unverified; a turn that starts meanwhile is still the start's candidate.
  const retried = step(unseen(), { type: 'readFailed' }, { type: 'turnStarted', id: 'mine' }, { type: 'retryVerify' },
    { type: 'readOk', status: 'active', head: { id: 'mine', status: 'inProgress' } })
  expect(retried.effects).toContainEqual({ type: 'bound', token: 1, turnId: 'mine' })
  expect(retried.state.turn).toMatchObject({ id: 'mine', role: 'owner', token: 1 })
})

test('T14 a refused start fails and goes idle at once, the owner\'s and a foreign one alike', () => {
  for (const role of ['untrusted', 'owner'] as const) {
    const { state, effects } = step(idle(), { type: 'requestStart', role, source: role === 'owner' ? 'owner' : 'forward', token: 1 },
      readIdle, { type: 'startRefused', token: 1 })
    expect(effects).toContainEqual({ type: 'settle', token: 1, status: 'failed' })
    expect(state.phase).toBe('idle')
    expect(types(effects)).toContain('admissible')
  }
})

test('T15 an owner turn ends only on its own turn/completed', () => {
  const state = running('owner', 'o1')
  expect(step(state, { type: 'turnCompleted', id: 'other', status: 'completed' }).state.phase).toBe('running')
  const { state: after, effects } = step(state, { type: 'turnCompleted', id: 'o1', status: 'completed' })
  expect(after.phase).toBe('idle')
  expect(effects).toContainEqual({ type: 'settle', token: 1, status: 'completed' })
  expect(types(effects)).toContain('admissible')
})

test('T16 a foreign turn\'s completion admits the queue at once: no transition follows it', () => {
  const { state, effects } = step(running(), { type: 'turnCompleted', id: 'u1', status: 'completed' })
  expect(state.phase).toBe('idle')
  expect(types(effects)).toEqual(['settle', 'persist', 'admissible'])
  expect(gateRecord(state)).toEqual({ v: 1, thread: 'main' })
  expect(hookRole(state)).toBe('owner')
  expect(step(state, { type: 'requestStart', role: 'owner', source: 'owner', token: 5 }).effects)
    .toEqual([{ type: 'sendRead', purpose: 'preflight' }])
})

test('T17 another turn\'s turn/completed changes nothing', () => {
  const state = running()
  const { state: after, effects } = step(state, { type: 'turnCompleted', id: 'g1', status: 'completed' })
  expect(after).toEqual(state)
  expect(effects).toEqual([])
})

test('T21/T23 /goal sends thread/goal/set at once; active on success, unchanged on refusal', () => {
  const { state: setting, effects } = step(idle(), { type: 'requestGoal', status: 'active', token: 3 })
  expect(setting.phase).toBe('goal-setting')
  expect(effects).toEqual([{ type: 'sendGoalSet', status: 'active', token: 3 }])
  // Also right after a foreign turn: nothing waits for a mode.
  const afterForward = step(running(), { type: 'turnCompleted', id: 'u1', status: 'completed' },
    { type: 'requestGoal', status: 'active', token: 4 })
  expect(afterForward.effects.at(-1)).toEqual({ type: 'sendGoalSet', status: 'active', token: 4 })
  const ok = step(setting, { type: 'goalSetOk', token: 3 })
  expect(ok.state.goal).toBe('active')
  expect(ok.state.phase).toBe('idle')
  expect(ok.effects).toEqual([{ type: 'goalResult', token: 3, ok: true }, { type: 'goalChanged', active: true }])
  const refused = step(setting, { type: 'goalSetRefused', token: 3 })
  expect(refused.state.goal).toBe('off')
  expect(refused.state.phase).toBe('idle')
  expect(refused.effects).toEqual([{ type: 'goalResult', token: 3, ok: false }, { type: 'admissible' }])
})

test('T24 pausing a goal is admitted in every connected phase', () => {
  for (const state of [idle(), running(), goalOn(), initialGate('main', 'unverified'),
    step(idle(), { type: 'requestGoal', status: 'active', token: 3 }).state]) {
    expect(step(state, { type: 'requestGoal', status: 'paused', token: 4 }).effects)
      .toEqual([{ type: 'sendGoalSet', status: 'paused', token: 4 }])
  }
  // A successful pause turns the hold off at once and drains the queue.
  const paused = step(goalOn(), { type: 'requestGoal', status: 'paused', token: 4 }, { type: 'goalSetOk', token: 4 })
  expect(paused.state.goal).toBe('off')
  expect(types(paused.effects)).toEqual(['sendGoalSet', 'goalResult', 'goalChanged', 'admissible'])
})

test('T25 a turn Codex starts while the goal is active is the owner\'s goal turn', () => {
  const { state } = step(goalOn(), { type: 'turnStarted', id: 'g1' })
  expect(state.turn).toMatchObject({ role: 'owner', source: 'goal', id: 'g1' })
  expect(hookRole(state)).toBe('owner')
  expect(steerTarget(state)).toBe('g1')
  const done = step(state, { type: 'turnCompleted', id: 'g1', status: 'completed' })
  expect(done.effects).toContainEqual({ type: 'observedResult', turnId: 'g1', source: 'goal', status: 'completed' })
})

test('T25b the first goal turn\'s turn/started before the thread/goal/set response is the owner\'s goal turn', () => {
  const setting = step(idle(), { type: 'requestGoal', status: 'active', token: 3 }).state
  const { state } = step(setting, { type: 'turnStarted', id: 'g1' }, { type: 'goalSetOk', token: 3 })
  expect(state.phase).toBe('running')
  expect(state.goal).toBe('active')
  expect(state.turn).toMatchObject({ role: 'owner', source: 'goal', id: 'g1' })
  const refused = step(setting, { type: 'turnStarted', id: 'g1' }, { type: 'goalSetRefused', token: 3 })
  expect(refused.state.turn).toMatchObject({ role: 'untrusted', id: 'g1' })
  expect(refused.effects).toContainEqual({ type: 'sendInterrupt', turnId: 'g1' })
})

test('T26 a turn Codex starts after an owner turn with steers is the owner\'s', () => {
  let state = running('owner', 'o1')
  state = step(state, { type: 'requestSteer', expected: 'o1' }, { type: 'turnCompleted', id: 'o1', status: 'completed' }).state
  const { state: next } = step(state, { type: 'turnStarted', id: 'p1' })
  expect(next.turn).toMatchObject({ role: 'owner', source: 'pending-input', id: 'p1' })
  const done = step(next, { type: 'turnCompleted', id: 'p1', status: 'completed' })
  expect(done.effects).toContainEqual({ type: 'observedResult', turnId: 'p1', source: 'pending-input', status: 'completed' })
  // Without a steer the same turn is unexplained.
  const plain = step(running('owner', 'o1'), { type: 'turnCompleted', id: 'o1', status: 'completed' },
    { type: 'turnStarted', id: 'p1' })
  expect(plain.state.turn).toMatchObject({ role: 'untrusted', source: 'unknown' })
})

test('T27 an unexplained turn is untrusted; its end admits the queue', () => {
  const { state, effects } = step(idle(), { type: 'turnStarted', id: 'x1' })
  expect(state.turn).toMatchObject({ role: 'untrusted', source: 'unknown', id: 'x1' })
  expect(effects).toContainEqual({ type: 'warn', code: 'unexpected-turn' })
  expect(hookRole(state)).toBe('agent')
  const done = step(state, { type: 'turnCompleted', id: 'x1', status: 'completed' })
  expect(done.state.phase).toBe('idle')
  expect(types(done.effects)).toContain('admissible')
  // Its answer is nobody's to deliver: the session delivers only goal and pending-input results.
  expect(done.effects).toContainEqual({ type: 'observedResult', turnId: 'x1', source: 'unknown', status: 'completed' })
})

test('T28 turn/started during preflight or starting never binds the turn', () => {
  const pre = step(idle(), { type: 'requestStart', role: 'untrusted', source: 'forward', token: 1 }, { type: 'turnStarted', id: 'g1' })
  expect(pre.state.turn?.id).toBeUndefined()
  expect(pre.state.seen).toContain('g1')
  const starting = step(idle(), { type: 'requestStart', role: 'untrusted', source: 'forward', token: 1 }, readIdle,
    { type: 'turnStarted', id: 'g1' }, { type: 'turnCompleted', id: 'g1', status: 'completed' })
  expect(starting.state.turn?.id).toBeUndefined()
  expect(starting.state.phase).toBe('starting')
  expect(types(starting.effects)).not.toContain('settle')
})

test('T29 a compaction binds the first turn/started after its response and is not steerable', () => {
  const { state } = step(idle(), { type: 'requestCompact', token: 1 }, readIdle)
  expect(state.phase).toBe('starting')
  const acked = step(state, { type: 'compactOk', token: 1 })
  expect(acked.state.phase).toBe('starting')
  const bound = step(acked.state, { type: 'turnStarted', id: 'c1' })
  expect(bound.state.turn).toMatchObject({ id: 'c1', source: 'compact', role: 'owner' })
  expect(steerTarget(bound.state)).toBeUndefined()
  expect(step(bound.state, { type: 'requestSteer', expected: 'c1' }).effects).toEqual([{ type: 'steer', admitted: false }])
  const done = step(bound.state, { type: 'turnCompleted', id: 'c1', status: 'completed' })
  expect(done.effects).toContainEqual({ type: 'settle', token: 1, status: 'completed' })
  // Its turn/started before the `{}` response binds once the response arrives.
  const early = step(idle(), { type: 'requestCompact', token: 1 }, readIdle, { type: 'turnStarted', id: 'c1' }, { type: 'compactOk', token: 1 })
  expect(early.state.turn).toMatchObject({ id: 'c1', source: 'compact' })
  // Two new turns before the response: no guessing; Codex's read decides and binds neither to the compaction.
  const two = step(idle(), { type: 'requestCompact', token: 1 }, readIdle, { type: 'turnStarted', id: 'c1' },
    { type: 'turnStarted', id: 'x1' }, { type: 'compactOk', token: 1 })
  expect(two.state.phase).toBe('verifying')
  expect(two.effects.at(-1)).toEqual({ type: 'sendRead', purpose: 'verify' })
  const read = step(two.state, { type: 'readOk', status: 'active', head: { id: 'x1', status: 'inProgress' } })
  expect(read.effects).toContainEqual({ type: 'settle', token: 1, status: 'failed' })
  expect(read.state.turn).toMatchObject({ id: 'x1', role: 'untrusted' })
})

test('T30 stop interrupts the bound turn and keeps the phase until its completion', () => {
  const { state, effects } = step(running(), { type: 'requestStop' })
  expect(effects).toEqual([{ type: 'sendInterrupt', turnId: 'u1' }])
  expect(state.phase).toBe('running')
})

test('T31 an interrupt refused by Codex verifies the thread instead of releasing it', () => {
  const { state, effects } = step(running(), { type: 'requestStop' }, { type: 'interruptRefused', turnId: 'u1' })
  expect(state.phase).toBe('verifying')
  expect(effects.at(-1)).toEqual({ type: 'sendRead', purpose: 'verify' })
  const released = step(state, { type: 'readOk', status: 'idle' })
  expect(released.effects).toContainEqual({ type: 'settle', token: 1, status: 'interrupted' })
  expect(released.state.phase).toBe('idle')
})

test('T32 a stop before the id is known interrupts as soon as it is bound', () => {
  const starting = step(idle(), { type: 'requestStart', role: 'untrusted', source: 'forward', token: 1 }, readIdle, { type: 'requestStop' })
  expect(types(starting.effects)).not.toContain('sendInterrupt')
  const bound = step(starting.state, { type: 'startOk', token: 1, turnId: 'u1' })
  expect(bound.effects).toContainEqual({ type: 'sendInterrupt', turnId: 'u1' })
  const pre = step(idle(), { type: 'requestStart', role: 'untrusted', source: 'forward', token: 1 }, { type: 'requestStop' }, readIdle)
  expect(pre.effects).toContainEqual({ type: 'refuse', token: 1, reason: 'stopped' })
  expect(types(pre.effects)).not.toContain('sendTurnStart')
  expect(pre.state.phase).toBe('idle')
})

test('T33 a steer is admitted only into a running owner turn with the expected id', () => {
  const owner = running('owner', 'o1')
  const ok = step(owner, { type: 'requestSteer', expected: 'o1' })
  expect(ok.effects).toEqual([{ type: 'steer', admitted: true }])
  expect(ok.state.turn?.steers).toBe(1)
  expect(step(owner, { type: 'requestSteer', expected: 'o0' }).effects).toEqual([{ type: 'steer', admitted: false }])
  expect(step(running(), { type: 'requestSteer', expected: 'u1' }).effects).toEqual([{ type: 'steer', admitted: false }])
  expect(step(idle(), { type: 'requestSteer', expected: undefined }).effects).toEqual([{ type: 'steer', admitted: false }])
  const stopped = step(owner, { type: 'requestStop' }).state
  expect(step(stopped, { type: 'requestSteer', expected: 'o1' }).effects).toEqual([{ type: 'steer', admitted: false }])
  // A steer Codex refused is not counted.
  expect(step(ok.state, { type: 'steerSettled', turnId: 'o1', ok: false }).state.turn?.steers).toBe(0)
})

test('T35 starts, compaction and /goal are refused outside idle and while a goal is active', () => {
  const goal = goalOn()
  expect(step(goal, { type: 'requestStart', role: 'owner', source: 'owner', token: 1 }).effects)
    .toEqual([{ type: 'refuse', token: 1, reason: 'goal' }])
  expect(step(goal, { type: 'requestStart', role: 'untrusted', source: 'forward', token: 1 }).effects)
    .toEqual([{ type: 'refuse', token: 1, reason: 'goal' }])
  expect(step(running(), { type: 'requestStart', role: 'owner', source: 'owner', token: 2 }).effects)
    .toEqual([{ type: 'refuse', token: 2, reason: 'busy' }])
  expect(step(running(), { type: 'requestCompact', token: 2 }).effects)
    .toEqual([{ type: 'refuse', token: 2, reason: 'busy' }])
  expect(step(running(), { type: 'requestGoal', status: 'active', token: 2 }).effects)
    .toEqual([{ type: 'goalResult', token: 2, ok: false, reason: 'busy' }])
  const setting = step(idle(), { type: 'requestGoal', status: 'active', token: 3 }).state
  expect(step(setting, { type: 'requestStart', role: 'owner', source: 'owner', token: 4 }).effects)
    .toEqual([{ type: 'refuse', token: 4, reason: 'transition' }])
  expect(isBusy(running())).toBe(true)
  expect(isBusy(setting)).toBe(true)
  expect(isBusy(idle())).toBe(false)
})

test('T36 the goal hold follows Codex; a goal that turns off in idle drains the queue', () => {
  const { state, effects } = step(goalOn(), { type: 'goalUpdated', status: 'off' })
  expect(state.goal).toBe('off')
  expect(effects).toEqual([{ type: 'goalChanged', active: false }, { type: 'admissible' }])
  // A goal the model creates is held like any other; it is never paused by the bridge.
  const created = step(running(), { type: 'goalUpdated', status: 'active' })
  expect(created.state.goal).toBe('active')
  expect(types(created.effects)).toEqual(['goalChanged'])
})

test('T38 a timeout closes the connection; the closed gate refuses everything', () => {
  const starting = step(idle(), { type: 'requestStart', role: 'untrusted', source: 'forward', token: 1 }, readIdle).state
  const setting = step(idle(), { type: 'requestGoal', status: 'active', token: 3 }).state
  for (const state of [starting, setting, running(), idle()]) {
    const closed = step(state, { type: 'fatal', reason: 'timeout' })
    expect(closed.state.phase).toBe('closed')
    expect(closed.effects).toEqual([{ type: 'closeConnection' }])
    expect(hookRole(closed.state)).toBe('agent')
    expect(step(closed.state, { type: 'requestStart', role: 'owner', source: 'owner', token: 5 }).effects)
      .toEqual([{ type: 'refuse', token: 5, reason: 'closed' }])
    expect(step(closed.state, { type: 'requestGoal', status: 'active', token: 6 }).effects)
      .toEqual([{ type: 'goalResult', token: 6, ok: false, reason: 'closed' }])
  }
})

test('T40 a new main thread gets a new gate; replacing is refused while a turn is bound', () => {
  expect(canReplace(undefined)).toBe(true)
  expect(canReplace(idle())).toBe(true)
  expect(canReplace(initialGate('main', 'unverified'))).toBe(true)
  expect(canReplace(running())).toBe(false)
  expect(canReplace(step(idle(), { type: 'requestGoal', status: 'active', token: 3 }).state)).toBe(false)
  expect(canReplace(step(idle(), { type: 'requestStart', role: 'owner', source: 'owner', token: 1 }).state)).toBe(false)
})

test('record store: write-ahead record round trip, 0600; a damaged or foreign record reads as no turn; an old record still reads', () => {
  const dir = mkdtempSync(join(tmpdir(), 'krot-gate-store-'))
  dirs.push(dir)
  const file = threadGatePath(join(dir, 'thread.json'))
  expect(file).toBe(join(dir, 'codex-turn-gate.json'))
  const store = new ThreadGateStore(file)
  expect(store.read('main')).toEqual({ v: 1, thread: 'main' })
  store.write({ v: 1, thread: 'main', turn: { role: 'untrusted', source: 'forward' } })
  expect(statSync(file).mode & 0o777).toBe(0o600)
  expect(store.read('main')).toEqual({ v: 1, thread: 'main', turn: { role: 'untrusted', source: 'forward' } })
  expect(store.read('other')).toEqual({ v: 1, thread: 'other' })
  // A record of the build that switched modes: its turn still counts, its mode is ignored.
  writeFileSync(file, '{"v":1,"thread":"main","mode":"restricted","turn":{"role":"untrusted","source":"forward","id":"u1"}}')
  expect(store.read('main')).toEqual({ v: 1, thread: 'main', turn: { role: 'untrusted', source: 'forward', id: 'u1' } })
  writeFileSync(file, '{"v":1,"thread":"main","turn":{"role":"root"}}')
  expect(store.read('main')).toEqual({ v: 1, thread: 'main' })
  store.delete()
  expect(() => readFileSync(file)).toThrow()
})

// Seeded property test over random event sequences (design 3.5).
function prng(seed: number): () => number {
  let x = seed >>> 0
  return () => {
    x ^= x << 13; x >>>= 0
    x ^= x >>> 17
    x ^= x << 5; x >>>= 0
    return x / 0x1_0000_0000
  }
}

test('invariants hold over 2000 random event sequences (seeded): read-before-start, binding sources, one answer per start', () => {
  const random = prng(20261201)
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!
  const ids = ['a', 'b', 'c', 'd']
  const statuses = ['completed', 'interrupted', 'failed'] as const
  for (let run = 0; run < 2000; run++) {
    let state = pick([idle(), initialGate('main', 'unverified'),
      initialGate('main', 'unverified', { role: 'untrusted', source: 'forward' })])
    let token = 0
    const resolved = new Map<number, number>()
    const requested = new Set<number>()
    const random_event = (): GateEvent => {
      const turnToken = state.turn?.token ?? token
      const options: GateEvent[] = [
        { type: 'connect' },
        { type: 'retryVerify' },
        { type: 'requestStart', role: pick(['owner', 'untrusted'] as const), source: 'forward', token: ++token },
        { type: 'requestCompact', token: ++token },
        { type: 'requestSteer', expected: pick([...ids, state.turn?.id]) },
        { type: 'steerSettled', turnId: pick(ids), ok: random() < 0.5 },
        { type: 'requestStop' },
        { type: 'requestGoal', status: pick(['active', 'paused'] as const), token: 1000 + run },
        { type: 'readOk', status: pick(['idle', 'notLoaded', 'active', 'systemError'] as const),
          head: { id: pick(ids), status: pick(['inProgress', 'completed'] as const) } },
        { type: 'readFailed' },
        { type: 'startOk', token: turnToken, turnId: pick(ids) },
        { type: 'compactOk', token: turnToken },
        { type: 'startMalformed', token: turnToken },
        { type: 'startRefused', token: turnToken },
        { type: 'goalSetOk', token: 1000 + run }, { type: 'goalSetRefused', token: 1000 + run },
        { type: 'interruptRefused', turnId: pick(ids) },
        { type: 'turnStarted', id: pick(ids) },
        { type: 'turnCompleted', id: pick([...ids, state.turn?.id ?? 'a']), status: pick(statuses) },
        { type: 'goalUpdated', status: pick(['active', 'off'] as const) },
      ]
      if (random() < 0.01) options.push({ type: 'fatal', reason: 'closed' })
      return pick(options)
    }
    const apply = (event: GateEvent) => {
      if (event.type === 'requestStart' || event.type === 'requestCompact') requested.add(event.token)
      const before = state
      const { state: after, effects } = reduce(state, event)
      for (const effect of effects) {
        // I2: a start goes out only right after a preflight read that saw an idle thread.
        if (effect.type === 'sendTurnStart' || effect.type === 'sendCompact') {
          expect(before.phase).toBe('preflight')
          expect(event.type === 'readOk' && (event.status === 'idle' || event.status === 'notLoaded')).toBe(true)
        }
        // I6: one answer per start.
        if (effect.type === 'settle' || effect.type === 'refuse') {
          resolved.set(effect.token, (resolved.get(effect.token) ?? 0) + 1)
          expect(resolved.get(effect.token)).toBe(1)
        }
        // I7: a start without an id is bound only to a turn seen starting after its send.
        if (effect.type === 'bound' && before.turn?.noId) {
          expect(before.seenAtSend).not.toContain(effect.turnId)
          expect(before.early[effect.turnId] !== undefined || event.type === 'turnStarted').toBe(true)
        }
      }
      // I4: an id is bound only by a response, a verify read or an observed start.
      if (after.turn?.id && after.turn.id !== before.turn?.id) {
        expect(['readOk', 'startOk', 'compactOk', 'startMalformed', 'turnStarted', 'turnCompleted']).toContain(event.type)
      }
      if (after.turn && (after.turn.role === 'untrusted' || after.turn.collision)) expect(hookRole(after)).toBe('agent')
      state = after
    }
    const length = 5 + Math.floor(random() * 40)
    for (let i = 0; i < length; i++) apply(random_event())
    // Drain: Codex answers everything in flight; every start ends with exactly one answer or the gate is closed.
    for (let i = 0; i < 30 && state.phase !== 'closed'; i++) {
      const turn = state.turn
      if (state.phase === 'preflight') apply(readIdle)
      else if (state.phase === 'starting' && turn?.source === 'compact') apply(turn.compactAcked ? { type: 'turnStarted', id: 'z' + i } : { type: 'compactOk', token: turn.token! })
      else if (state.phase === 'starting') apply({ type: 'startOk', token: turn!.token!, turnId: 'z' + i })
      else if (state.phase === 'running') apply({ type: 'turnCompleted', id: turn!.id!, status: 'completed' })
      else if (state.phase === 'verifying') apply(readIdle)
      else if (state.phase === 'unverified') apply({ type: 'retryVerify' })
      else if (state.goalInFlight !== undefined) apply({ type: 'goalSetOk', token: state.goalInFlight })
      else break
    }
    if (state.phase !== 'closed') for (const id of requested) expect(resolved.get(id)).toBe(1)
  }
})

test('review thread-gate.ts:256 a goal continuation is the owner\'s only for a goal the bridge set for the owner', () => {
  // A forward turn created the goal (its tools may) and ended: Codex's continuation is nobody's owner turn.
  const foreign = step(running(), { type: 'goalUpdated', status: 'active' }, { type: 'turnCompleted', id: 'u1', status: 'completed' },
    { type: 'turnStarted', id: 'g2' })
  expect(foreign.state.turn).toMatchObject({ role: 'untrusted', source: 'unknown', id: 'g2' })
  expect(hookRole(foreign.state)).toBe('agent')
  expect(steerTarget(foreign.state)).toBeUndefined()
  // An owner goal a foreign turn re-set (a new objective) loses its owner provenance too.
  const owner: GateState = { ...running(), goal: 'active', goalByBridge: true }
  const replaced = step(owner, { type: 'goalUpdated', status: 'active' }, { type: 'turnCompleted', id: 'u1', status: 'completed' },
    { type: 'turnStarted', id: 'g3' })
  expect(replaced.state.turn).toMatchObject({ role: 'untrusted', id: 'g3' })
  // A verify read after a restart binds a running goal turn as the owner's only for a bridge-set goal.
  const restarted = step(initialGate('main', 'unverified'), { type: 'goalUpdated', status: 'active' }, { type: 'connect' },
    { type: 'readOk', status: 'active', head: { id: 'g4', status: 'inProgress' } })
  expect(restarted.state.turn).toMatchObject({ role: 'untrusted', id: 'g4' })
  // The owner's own /goal keeps its continuations the owner's (T25).
  expect(step(goalOn(), { type: 'turnStarted', id: 'g1' }).state.turn).toMatchObject({ role: 'owner', source: 'goal' })
})

test('review thread-gate.ts:444 a start without an id never binds a completion it never saw start', () => {
  const sent = () => step(idle(), { type: 'requestStart', role: 'owner', source: 'owner', token: 1 }, readIdle).state
  // An unrelated turn's completion arrives while the owner start awaits its reply; then the reply carries no id.
  const malformed = step(sent(), { type: 'turnCompleted', id: 'x7', status: 'completed' }, { type: 'startMalformed', token: 1 })
  expect(types(malformed.effects)).not.toContain('bound')
  expect(malformed.effects).not.toContainEqual({ type: 'settle', token: 1, status: 'completed' })
  expect(malformed.state.phase).toBe('verifying')
  // The verify read reports idle: the completion still is not the start's; the request fails visibly.
  const read = step(malformed.state, readIdle)
  expect(read.effects).toContainEqual({ type: 'settle', token: 1, status: 'failed' })
  expect(types(read.effects)).not.toContain('bound')
  // Same while the verify read runs: a bare completion never binds.
  const during = step(malformed.state, { type: 'turnCompleted', id: 'x8', status: 'completed' }, readIdle)
  expect(during.effects).toContainEqual({ type: 'settle', token: 1, status: 'failed' })
  expect(types(during.effects)).not.toContain('bound')
})
