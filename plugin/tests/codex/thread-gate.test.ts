import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  gateRecord, hookRole, initialGate, isBusy, reduce, steerTarget, canReplace,
  type GateEffect, type GateEvent, type GateState,
} from '../../src/codex/thread-gate.js'
import { ThreadGateStore, threadGatePath } from '../../src/codex/thread-gate-store.js'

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
const idle = (mode: 'owner' | 'restricted' | 'unknown' = 'owner') => initialGate('main', 'idle', mode)
const readIdle: GateEvent = { type: 'readOk', status: 'idle' }

/** An untrusted (or owner) turn started and bound with id `u1` (or the given id). */
function running(role: 'owner' | 'untrusted' = 'untrusted', id = 'u1', state = idle()): GateState {
  return step(state, { type: 'requestStart', role, source: role === 'owner' ? 'owner' : 'forward', token: 1 }, readIdle,
    { type: 'startOk', token: 1, turnId: id }).state
}

test('T01 connect takes the mode from the resume reply and reads the thread', () => {
  const { state, effects } = step(initialGate('main', 'unverified', 'unknown'), { type: 'connect', mode: 'restricted' })
  expect(state.phase).toBe('verifying')
  expect(state.mode).toBe('restricted')
  expect(effects).toEqual([{ type: 'sendRead', purpose: 'verify' }])
  expect(hookRole(state)).toBe('agent')
})

test('T02 a verified idle thread in owner mode becomes idle and drains the queue', () => {
  const { state, effects } = step(initialGate('main', 'unverified', 'unknown'), { type: 'connect', mode: 'owner' }, readIdle)
  expect(state.phase).toBe('idle')
  expect(types(effects)).toEqual(['sendRead', 'persist', 'admissible'])
  expect(hookRole(state)).toBe('owner')
  // A record turn of an earlier process is over: dropped, nothing restores in owner mode.
  const recorded = step(initialGate('main', 'unverified', 'unknown', { role: 'owner', source: 'owner', id: 'o1' }),
    { type: 'connect', mode: 'owner' }, { type: 'readOk', status: 'notLoaded' })
  expect(recorded.state.turn).toBeUndefined()
  expect(recorded.effects).toContainEqual({ type: 'persist', record: { v: 1, thread: 'main', mode: 'owner' } })
})

test('T03 a verified idle thread in restricted or unknown mode restores before it admits anything', () => {
  for (const mode of ['restricted', 'unknown'] as const) {
    const { state, effects } = step(initialGate('main', 'unverified', 'unknown', { role: 'untrusted', source: 'forward' }),
      { type: 'connect', mode }, readIdle)
    expect(state.phase).toBe('restoring')
    expect(types(effects)).toContain('sendRestore')
    expect(types(effects)).not.toContain('admissible')
    expect(hookRole(state)).toBe('agent')
    expect(state.turn).toBeUndefined()
  }
})

test('T04 an active thread binds the in-progress turn with the recorded role; without a record it is untrusted', () => {
  const active: GateEvent = { type: 'readOk', status: 'active', head: { id: 'u1', status: 'inProgress' } }
  const recorded = step(initialGate('main', 'unverified', 'unknown', { role: 'untrusted', source: 'forward' }),
    { type: 'connect', mode: 'restricted' }, active)
  expect(recorded.state.phase).toBe('running')
  expect(recorded.state.turn).toMatchObject({ role: 'untrusted', source: 'forward', id: 'u1' })
  expect(types(recorded.effects)).not.toContain('sendRestore')
  const owner = step(initialGate('main', 'unverified', 'unknown', { role: 'owner', source: 'owner', id: 'u1' }),
    { type: 'connect', mode: 'owner' }, active)
  expect(owner.state.turn).toMatchObject({ role: 'owner', id: 'u1' })
  expect(hookRole(owner.state)).toBe('owner')
  const none = step(initialGate('main', 'unverified', 'unknown'), { type: 'connect', mode: 'owner' }, active)
  expect(none.state.turn).toMatchObject({ role: 'untrusted', source: 'unknown', id: 'u1' })
  expect(hookRole(none.state)).toBe('agent')
  // A record naming another turn does not lend its role.
  const other = step(initialGate('main', 'unverified', 'unknown', { role: 'owner', source: 'owner', id: 'o0' }),
    { type: 'connect', mode: 'owner' }, active)
  expect(other.state.turn).toMatchObject({ role: 'untrusted', id: 'u1' })
})

test('T05 an unreadable or inconsistent thread stays unverified and admits nothing', () => {
  const start = step(initialGate('main', 'unverified', 'unknown'), { type: 'connect', mode: 'owner' }).state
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

test('T08 an idle preflight persists the record, then sends turn/start with the role\'s mode', () => {
  const { state, effects } = step(idle(), { type: 'requestStart', role: 'untrusted', source: 'forward', token: 1 }, readIdle)
  expect(state.phase).toBe('starting')
  expect(state.mode).toBe('restricted')
  expect(effects.slice(1)).toEqual([
    { type: 'persist', record: { v: 1, thread: 'main', mode: 'restricted', turn: { role: 'untrusted', source: 'forward' } } },
    { type: 'sendTurnStart', token: 1, role: 'untrusted' },
  ])
  const owner = step(idle(), { type: 'requestStart', role: 'owner', source: 'owner', token: 2 }, readIdle)
  expect(owner.state.mode).toBe('owner')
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
  expect(state.phase).toBe('restoring')
  expect(types(effects).filter(type => type === 'sendRestore')).toHaveLength(1)
})

test('T12 a response carrying an id seen before the send is a collision: interrupt, alert, untrusted', () => {
  // An owner turn ran as o1; Codex still runs it when an owner start is answered with o1.
  const base = step(idle(), { type: 'requestStart', role: 'owner', source: 'owner', token: 1 }, readIdle,
    { type: 'startOk', token: 1, turnId: 'o1' }, { type: 'turnCompleted', id: 'o1', status: 'completed' }).state
  const { state, effects } = step(base, { type: 'requestStart', role: 'owner', source: 'owner', token: 2 }, readIdle,
    { type: 'startOk', token: 2, turnId: 'o1' })
  expect(state.turn).toMatchObject({ id: 'o1', role: 'untrusted', collision: true })
  expect(state.mode).toBe('unknown')
  expect(effects).toContainEqual({ type: 'sendInterrupt', turnId: 'o1' })
  expect(effects).toContainEqual({ type: 'alertOwner', code: 'turn-collision' })
  expect(hookRole(state)).toBe('agent')
  expect(steerTarget(state)).toBeUndefined()
  const done = step(state, { type: 'turnCompleted', id: 'o1', status: 'completed' })
  expect(done.effects).toContainEqual({ type: 'settle', token: 2, status: 'interrupted' })
  expect(done.state.phase).toBe('restoring')
})

test('T13 a response without a turn id goes to verifying and sends no restore', () => {
  const { state, effects } = step(idle(), { type: 'requestStart', role: 'untrusted', source: 'forward', token: 1 }, readIdle,
    { type: 'startMalformed', token: 1 })
  expect(state.phase).toBe('verifying')
  expect(state.turn).toMatchObject({ role: 'untrusted', token: 1 })
  expect(types(effects)).not.toContain('sendRestore')
  expect(effects.at(-1)).toEqual({ type: 'sendRead', purpose: 'verify' })
  expect(hookRole(state)).toBe('agent')
})

test('T14 a refused untrusted start restores; a refused owner start in owner mode goes idle', () => {
  const untrusted = step(idle(), { type: 'requestStart', role: 'untrusted', source: 'forward', token: 1 }, readIdle,
    { type: 'startRefused', token: 1 })
  expect(untrusted.effects).toContainEqual({ type: 'settle', token: 1, status: 'failed' })
  expect(untrusted.state.phase).toBe('restoring')
  expect(untrusted.state.mode).toBe('unknown')
  expect(types(untrusted.effects)).toContain('sendRestore')
  const owner = step(idle(), { type: 'requestStart', role: 'owner', source: 'owner', token: 1 }, readIdle,
    { type: 'startRefused', token: 1 })
  expect(owner.state.phase).toBe('idle')
  expect(types(owner.effects)).toContain('admissible')
  expect(types(owner.effects)).not.toContain('sendRestore')
})

test('T15 an owner turn ends only on its own turn/completed', () => {
  const state = running('owner', 'o1')
  expect(step(state, { type: 'turnCompleted', id: 'other', status: 'completed' }).state.phase).toBe('running')
  const { state: after, effects } = step(state, { type: 'turnCompleted', id: 'o1', status: 'completed' })
  expect(after.phase).toBe('idle')
  expect(effects).toContainEqual({ type: 'settle', token: 1, status: 'completed' })
  expect(types(effects)).toContain('admissible')
})

test('T16 an untrusted turn\'s completion sends exactly one restore and admits nothing until it answers', () => {
  const { state, effects } = step(running(), { type: 'turnCompleted', id: 'u1', status: 'completed' })
  expect(state.phase).toBe('restoring')
  expect(types(effects).filter(type => type === 'sendRestore')).toHaveLength(1)
  expect(types(effects)).not.toContain('admissible')
  expect(gateRecord(state)).toEqual({ v: 1, thread: 'main', mode: 'restricted' })
  expect(step(state, { type: 'requestStart', role: 'owner', source: 'owner', token: 5 }).effects)
    .toEqual([{ type: 'refuse', token: 5, reason: 'transition' }])
  expect(hookRole(state)).toBe('agent')
})

test('T17 another turn\'s turn/completed changes nothing', () => {
  const state = running()
  const { state: after, effects } = step(state, { type: 'turnCompleted', id: 'g1', status: 'completed' })
  expect(after).toEqual(state)
  expect(effects).toEqual([])
})

test('T18 a successful restore sets owner mode and drains the queue', () => {
  const restoring = step(running(), { type: 'turnCompleted', id: 'u1', status: 'completed' }).state
  const { state, effects } = step(restoring, { type: 'restoreOk' })
  expect(state.phase).toBe('idle')
  expect(state.mode).toBe('owner')
  expect(types(effects)).toEqual(['persist', 'admissible'])
  expect(hookRole(state)).toBe('owner')
})

test('T19 a refused restore stays restricted, refuses /goal and still admits turns that carry their mode', () => {
  const restoring = step(running(), { type: 'turnCompleted', id: 'u1', status: 'completed' }).state
  const { state, effects } = step(restoring, { type: 'restoreRefused' })
  expect(state.phase).toBe('idle')
  expect(state.mode).toBe('restricted')
  expect(types(effects)).toEqual(['warn', 'alertOwner', 'admissible'])
  expect(hookRole(state)).toBe('agent')
  // /goal restores first; refused again, the goal is refused.
  const goal = step(state, { type: 'requestGoal', status: 'active', token: 7 }, { type: 'restoreRefused' })
  expect(goal.effects).toContainEqual({ type: 'goalResult', token: 7, ok: false, reason: 'restore-refused' })
  expect(types(goal.effects)).not.toContain('sendGoalSet')
  // An owner turn carries the owner mode itself.
  const owner = step(goal.state, { type: 'requestStart', role: 'owner', source: 'owner', token: 8 }, readIdle,
    { type: 'startOk', token: 8, turnId: 'o2' })
  expect(owner.state.mode).toBe('owner')
  expect(hookRole(owner.state)).toBe('owner')
})

test('T20 an idle thread that is not in owner mode restores by itself, once', () => {
  const { state, effects } = step(idle('owner'), { type: 'settingsUpdated', mode: 'restricted' })
  expect(state.phase).toBe('restoring')
  expect(types(effects).filter(type => type === 'sendRestore')).toHaveLength(1)
  const again = step(state, { type: 'settingsUpdated', mode: 'unknown' })
  expect(types(again.effects)).not.toContain('sendRestore')
  // A refused restore stops the loop.
  const refused = step(state, { type: 'restoreRefused' }, { type: 'settingsUpdated', mode: 'restricted' })
  expect(types(refused.effects).filter(type => type === 'sendRestore')).toHaveLength(0)
})

test('T21 /goal in owner mode restores the owner mode, then sends thread/goal/set', () => {
  const { state, effects } = step(idle(), { type: 'requestGoal', status: 'active', token: 3 })
  expect(state.phase).toBe('restoring')
  expect(effects).toEqual([{ type: 'sendRestore' }])
  const set = step(state, { type: 'restoreOk' })
  expect(set.state.phase).toBe('goal-setting')
  expect(set.effects.at(-1)).toEqual({ type: 'sendGoalSet', status: 'active', token: 3 })
})

test('T22 /goal on a restricted thread restores first, then sets the goal', () => {
  const restricted = step(running(), { type: 'turnCompleted', id: 'u1', status: 'completed' }, { type: 'restoreRefused' }).state
  const { state, effects } = step(restricted, { type: 'requestGoal', status: 'active', token: 3 }, { type: 'restoreOk' })
  expect(types(effects)).toEqual(['sendRestore', 'persist', 'sendGoalSet'])
  expect(state.mode).toBe('owner')
  expect(state.phase).toBe('goal-setting')
})

test('T23 goal set outcome: active on success, unchanged on refusal', () => {
  const setting = step(idle(), { type: 'requestGoal', status: 'active', token: 3 }, { type: 'restoreOk' }).state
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
  for (const state of [idle(), running(), step(running(), { type: 'turnCompleted', id: 'u1', status: 'completed' }).state,
    initialGate('main', 'unverified', 'unknown')]) {
    expect(step(state, { type: 'requestGoal', status: 'paused', token: 4 }).effects)
      .toEqual([{ type: 'sendGoalSet', status: 'paused', token: 4 }])
  }
})

test('T25 a turn Codex starts while the goal is active is the owner\'s goal turn', () => {
  const active = step(idle(), { type: 'requestGoal', status: 'active', token: 3 }, { type: 'restoreOk' },
    { type: 'goalSetOk', token: 3 }).state
  const { state } = step(active, { type: 'turnStarted', id: 'g1' })
  expect(state.turn).toMatchObject({ role: 'owner', source: 'goal', id: 'g1' })
  expect(hookRole(state)).toBe('owner')
  expect(steerTarget(state)).toBe('g1')
  const done = step(state, { type: 'turnCompleted', id: 'g1', status: 'completed' })
  expect(done.effects).toContainEqual({ type: 'observedResult', turnId: 'g1', source: 'goal', status: 'completed' })
})

test('T25b the first goal turn\'s turn/started before the thread/goal/set response is the owner\'s goal turn', () => {
  const setting = step(idle(), { type: 'requestGoal', status: 'active', token: 3 }, { type: 'restoreOk' }).state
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

test('T27 an unexplained turn is untrusted and is followed by a restore', () => {
  const { state, effects } = step(idle(), { type: 'turnStarted', id: 'x1' })
  expect(state.turn).toMatchObject({ role: 'untrusted', source: 'unknown', id: 'x1' })
  expect(effects).toContainEqual({ type: 'warn', code: 'unexpected-turn' })
  expect(hookRole(state)).toBe('agent')
  const done = step(state, { type: 'turnCompleted', id: 'x1', status: 'completed' })
  expect(done.state.phase).toBe('restoring')
  expect(types(done.effects)).toContain('sendRestore')
  // During a restore the turn keeps its role and the late restoreOk does not make it owner.
  const restoring = step(running(), { type: 'turnCompleted', id: 'u1', status: 'completed' }).state
  const during = step(restoring, { type: 'turnStarted', id: 'x2' }, { type: 'restoreOk' })
  expect(during.state.turn).toMatchObject({ role: 'untrusted', id: 'x2' })
  expect(during.state.mode).not.toBe('owner')
  const after = step(during.state, { type: 'turnCompleted', id: 'x2', status: 'completed' })
  expect(types(after.effects)).toContain('sendRestore')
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
  // Not in restricted mode.
  expect(step(idle('restricted'), { type: 'requestCompact', token: 2 }).effects).toEqual([{ type: 'refuse', token: 2, reason: 'transition' }])
})

test('T30 stop interrupts the bound turn and keeps the phase until its completion', () => {
  const { state, effects } = step(running(), { type: 'requestStop' })
  expect(effects).toEqual([{ type: 'sendInterrupt', turnId: 'u1' }])
  expect(state.phase).toBe('running')
  expect(hookRole(state)).toBe('agent')
})

test('T31 an interrupt refused by Codex verifies the thread instead of releasing it', () => {
  const { state, effects } = step(running(), { type: 'requestStop' }, { type: 'interruptRefused', turnId: 'u1' })
  expect(state.phase).toBe('verifying')
  expect(effects.at(-1)).toEqual({ type: 'sendRead', purpose: 'verify' })
  expect(types(effects)).not.toContain('sendRestore')
  const released = step(state, { type: 'readOk', status: 'idle' })
  expect(released.effects).toContainEqual({ type: 'settle', token: 1, status: 'interrupted' })
  expect(released.state.phase).toBe('restoring')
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
  const goal = step(idle(), { type: 'requestGoal', status: 'active', token: 3 }, { type: 'restoreOk' }, { type: 'goalSetOk', token: 3 }).state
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
  expect(isBusy(running())).toBe(true)
  expect(isBusy(idle())).toBe(false)
})

test('T36 a goal that turns off in idle drains the queue', () => {
  const goal = step(idle(), { type: 'requestGoal', status: 'active', token: 3 }, { type: 'restoreOk' }, { type: 'goalSetOk', token: 3 }).state
  const { state, effects } = step(goal, { type: 'goalUpdated', status: 'off' })
  expect(state.goal).toBe('off')
  expect(effects).toEqual([{ type: 'goalChanged', active: false }, { type: 'admissible' }])
})

test('T41 a goal that turns active during or right after an untrusted turn is paused and reported', () => {
  const during = step(running(), { type: 'goalUpdated', status: 'active' })
  expect(during.state.goal).toBe('active')
  expect(during.effects).toContainEqual({ type: 'sendGoalSet', status: 'paused' })
  expect(during.effects).toContainEqual({ type: 'alertOwner', code: 'goal-from-untrusted-turn' })
  const after = step(running(), { type: 'turnCompleted', id: 'u1', status: 'completed' }, { type: 'restoreOk' },
    { type: 'goalUpdated', status: 'active' })
  expect(after.effects).toContainEqual({ type: 'sendGoalSet', status: 'paused' })
  expect(step(after.state, { type: 'requestStart', role: 'untrusted', source: 'forward', token: 9 }).effects)
    .toEqual([{ type: 'refuse', token: 9, reason: 'goal' }])
  // The owner's own goal is not paused.
  const own = step(idle(), { type: 'requestGoal', status: 'active', token: 3 }, { type: 'goalUpdated', status: 'active' })
  expect(types(own.effects)).not.toContain('alertOwner')
})

test('review: a goal tainted by an untrusted turn never gets an owner goal turn, even after a restore', () => {
  // The pause T41 sent was refused or is still in flight; the forward ends and the mode is restored.
  const tainted = step(running(), { type: 'goalUpdated', status: 'active' },
    { type: 'turnCompleted', id: 'u1', status: 'completed' }, { type: 'restoreOk' }).state
  expect(tainted.mode).toBe('owner')
  const { state, effects } = step(tainted, { type: 'turnStarted', id: 'g1' })
  expect(state.turn).toMatchObject({ role: 'untrusted', id: 'g1' })
  expect(effects).toContainEqual({ type: 'sendInterrupt', turnId: 'g1' })
  expect(hookRole(state)).toBe('agent')
  // The owner's own goal later is trusted again.
  const own = step(step(state, { type: 'turnCompleted', id: 'g1', status: 'interrupted' }, { type: 'restoreOk' },
    { type: 'goalUpdated', status: 'off' }).state, { type: 'requestGoal', status: 'active', token: 5 }, { type: 'restoreOk' },
    { type: 'goalSetOk', token: 5 }, { type: 'turnStarted', id: 'g2' })
  expect(own.state.turn).toMatchObject({ role: 'owner', source: 'goal' })
})

test('review: a goal the model creates in the owner turn after a forward is the owner\'s (no T41)', () => {
  const afterForward = step(running(), { type: 'turnCompleted', id: 'u1', status: 'completed' }, { type: 'restoreOk' }).state
  const owner = step(afterForward, { type: 'requestStart', role: 'owner', source: 'owner', token: 2 }, readIdle,
    { type: 'startOk', token: 2, turnId: 'o1' }).state
  const { effects } = step(owner, { type: 'goalUpdated', status: 'active' })
  expect(types(effects)).not.toContain('alertOwner')
  expect(types(effects)).not.toContain('sendGoalSet')
})

test('review: a pause while /goal waits for its restore cancels that goal', () => {
  const waiting = step(idle(), { type: 'requestGoal', status: 'active', token: 3 }).state
  const { state, effects } = step(waiting, { type: 'requestGoal', status: 'paused', token: 4 }, { type: 'restoreOk' })
  expect(effects).toContainEqual({ type: 'goalResult', token: 3, ok: false, reason: 'stopped' })
  expect(effects.filter(effect => effect.type === 'sendGoalSet')).toEqual([{ type: 'sendGoalSet', status: 'paused', token: 4 }])
  expect(state.phase).toBe('idle')
})

test('review: a compaction that sees two new turns before its response verifies the thread instead of guessing', () => {
  const { state, effects } = step(idle(), { type: 'requestCompact', token: 1 }, readIdle, { type: 'turnStarted', id: 'c1' },
    { type: 'turnStarted', id: 'x1' }, { type: 'compactOk', token: 1 })
  expect(state.phase).toBe('verifying')
  expect(effects.at(-1)).toEqual({ type: 'sendRead', purpose: 'verify' })
})

test('T37 owner settings observed during an untrusted turn interrupt it and alert the owner', () => {
  const { state, effects } = step(running(), { type: 'settingsUpdated', mode: 'owner' })
  expect(effects).toContainEqual({ type: 'sendInterrupt', turnId: 'u1' })
  expect(effects).toContainEqual({ type: 'alertOwner', code: 'mode-drift' })
  expect(state.mode).not.toBe('owner')
  expect(hookRole(state)).toBe('agent')
  expect(step(running(), { type: 'settingsUpdated', mode: 'restricted' }).effects).toEqual([])
})

test('T38 a timeout of turn/start, restore or goal set closes the connection', () => {
  const starting = step(idle(), { type: 'requestStart', role: 'untrusted', source: 'forward', token: 1 }, readIdle).state
  const restoring = step(running(), { type: 'turnCompleted', id: 'u1', status: 'completed' }).state
  const setting = step(idle(), { type: 'requestGoal', status: 'active', token: 3 }, { type: 'restoreOk' }).state
  for (const state of [starting, restoring, setting, running(), idle()]) {
    const closed = step(state, { type: 'fatal', reason: 'timeout' })
    expect(closed.state.phase).toBe('closed')
    expect(closed.effects).toEqual([{ type: 'closeConnection' }])
    expect(hookRole(closed.state)).toBe('agent')
    expect(step(closed.state, { type: 'requestStart', role: 'owner', source: 'owner', token: 5 }).effects)
      .toEqual([{ type: 'refuse', token: 5, reason: 'closed' }])
    // The record keeps the restriction across the restart.
    expect(gateRecord(closed.state).mode).toBe(state.mode)
  }
})

test('T40 a new main thread gets a new gate; replacing is refused while a turn is bound', () => {
  expect(canReplace(undefined)).toBe(true)
  expect(canReplace(idle())).toBe(true)
  expect(canReplace(initialGate('main', 'unverified', 'unknown'))).toBe(true)
  expect(canReplace(running())).toBe(false)
  expect(canReplace(step(running(), { type: 'turnCompleted', id: 'u1', status: 'completed' }).state)).toBe(false)
  expect(canReplace(step(idle(), { type: 'requestStart', role: 'owner', source: 'owner', token: 1 }).state)).toBe(false)
})

test('record store: write-ahead record round trip, 0600, and a damaged or foreign record reads as unknown', () => {
  const dir = mkdtempSync(join(tmpdir(), 'krot-gate-store-'))
  dirs.push(dir)
  const file = threadGatePath(join(dir, 'thread.json'))
  expect(file).toBe(join(dir, 'codex-turn-gate.json'))
  const store = new ThreadGateStore(file)
  expect(store.read('main')).toEqual({ v: 1, thread: 'main', mode: 'unknown' })
  store.write({ v: 1, thread: 'main', mode: 'restricted', turn: { role: 'untrusted', source: 'forward' } })
  expect(statSync(file).mode & 0o777).toBe(0o600)
  expect(store.read('main')).toEqual({ v: 1, thread: 'main', mode: 'restricted', turn: { role: 'untrusted', source: 'forward' } })
  expect(store.read('other')).toEqual({ v: 1, thread: 'other', mode: 'unknown' })
  writeFileSync(file, '{"v":1,"thread":"main","mode":"owner","turn":{"role":"root"}}')
  expect(store.read('main')).toEqual({ v: 1, thread: 'main', mode: 'unknown' })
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

test('invariants I1-I6 hold over 2000 random event sequences (seeded)', () => {
  const random = prng(20261130)
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!
  const ids = ['a', 'b', 'c', 'd']
  const statuses = ['completed', 'interrupted', 'failed'] as const
  for (let run = 0; run < 2000; run++) {
    let state = pick([idle(), idle('restricted'), initialGate('main', 'unverified', 'unknown'),
      initialGate('main', 'unverified', 'unknown', { role: 'untrusted', source: 'forward' })])
    let token = 0
    const resolved = new Map<number, number>()
    const requested = new Set<number>()
    let untrustedSent = false
    const random_event = (): GateEvent => {
      const turnToken = state.turn?.token ?? token
      const options: GateEvent[] = [
        { type: 'connect', mode: pick(['owner', 'restricted', 'unknown'] as const) },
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
        { type: 'restoreOk' }, { type: 'restoreRefused' },
        { type: 'goalSetOk', token: 1000 + run }, { type: 'goalSetRefused', token: 1000 + run },
        { type: 'interruptRefused', turnId: pick(ids) },
        { type: 'turnStarted', id: pick(ids) },
        { type: 'turnCompleted', id: pick([...ids, state.turn?.id ?? 'a']), status: pick(statuses) },
        { type: 'settingsUpdated', mode: pick(['owner', 'restricted', 'unknown'] as const) },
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
        // I1: a restore is never sent while a turn is bound or starting.
        if (effect.type === 'sendRestore') expect(after.turn).toBeUndefined()
        // I2: a start goes out only right after a preflight read that saw an idle thread.
        if (effect.type === 'sendTurnStart' || effect.type === 'sendCompact') {
          expect(before.phase).toBe('preflight')
          expect(event.type === 'readOk' && (event.status === 'idle' || event.status === 'notLoaded')).toBe(true)
          if (effect.type === 'sendTurnStart' && effect.role === 'untrusted') untrustedSent = true
        }
        // I6: one answer per start.
        if (effect.type === 'settle' || effect.type === 'refuse') {
          resolved.set(effect.token, (resolved.get(effect.token) ?? 0) + 1)
          expect(resolved.get(effect.token)).toBe(1)
        }
      }
      // I4: an id is bound only by a response, a verify read or an observed start.
      if (after.turn?.id && after.turn.id !== before.turn?.id) {
        expect(['readOk', 'startOk', 'compactOk', 'turnStarted', 'turnCompleted']).toContain(event.type)
      }
      // I5: a bound untrusted turn never reaches owner mode.
      const bound = before.turn?.id && (before.turn.role === 'untrusted' || before.turn.collision)
      // (connect is Codex's own statement in the resume reply and happens once per process, before any of these.)
      if (bound && event.type !== 'connect' && after.turn?.id === before.turn!.id && after.mode === 'owner' &&
          before.mode !== 'owner') {
        throw new Error('I5 broken by ' + JSON.stringify({ event, before }))
      }
      if (after.turn && (after.turn.role === 'untrusted' || after.turn.collision)) expect(hookRole(after)).toBe('agent')
      // I3: from an untrusted turn/start until a restore (or an owner turn carrying its mode) the hook says agent.
      if (event.type === 'restoreOk' || (event.type === 'startOk' && after.turn?.role === 'owner' && !after.turn.collision) ||
          event.type === 'connect') untrustedSent = false
      if (event.type === 'readOk' && before.phase === 'verifying' && after.mode === 'owner') untrustedSent = false
      if (untrustedSent) expect(hookRole(after)).toBe('agent')
      if (after.restoreInFlight || after.mode !== 'owner') expect(hookRole(after)).toBe('agent')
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
      else if (state.restoreInFlight) apply({ type: 'restoreOk' })
      else if (state.goalInFlight !== undefined) apply({ type: 'goalSetOk', token: state.goalInFlight })
      else break
    }
    if (state.phase !== 'closed') for (const id of requested) expect(resolved.get(id)).toBe(1)
  }
})
