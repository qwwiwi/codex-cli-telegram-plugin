import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CodexRpcError, type CodexEvent, type Json } from '../../src/codex/rpc.js'
import { CodexSession, TurnRefusedError } from '../../src/codex/session.js'

// CodexSession driven through the turn gate (docs/design/turn-roles.md) against an in-memory app-server.

const dirs: string[] = []
const sessions: CodexSession[] = []

afterEach(() => {
  for (const session of sessions.splice(0)) session.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type Call = { method: string; params: Json; nonFatal: number | undefined }
type Held = { method: string; nonFatal: number | undefined; resolve: (value: Json) => void; reject: (error: Error) => void }

/** The HeldRpc of session-untrusted.test.ts, extended: scripted reads and turn/start replies, reject, timeout. */
class ScriptRpc {
  readonly calls: Call[] = []
  readonly held: Held[] = []
  readonly reads: string[] = []
  readonly heads: Array<{ id: string; status: string }> = []
  readonly starts: Json[] = []
  readonly hold = new Set<string>()
  closed = () => {}
  private turns = 0
  private stopped = false

  constructor(private readonly sandbox: Json = { type: 'dangerFullAccess' }) {}

  async initialize(): Promise<void> {}

  request(method: string, params: Json, nonFatal?: number): Promise<Json> {
    this.calls.push({ method, params, nonFatal })
    if (this.stopped) return Promise.reject(new CodexRpcError('closed', 'closed'))
    if (this.hold.has(method)) {
      return new Promise((resolve, reject) => this.held.push({ method, nonFatal, resolve, reject }))
    }
    return Promise.resolve(this.answer(method, params))
  }

  release(method: string, value?: Json): void {
    for (const call of this.take(method)) call.resolve(value ?? this.answer(method, {}))
  }

  refuse(method: string): void {
    for (const call of this.take(method)) call.reject(new CodexRpcError('rejected', 'refused', -32600, 'refused'))
  }

  /** The RPC timer fired: a non-fatal request fails, a fatal one closes the connection (rpc.ts). */
  timeout(method: string): void {
    for (const call of this.take(method)) {
      call.reject(new CodexRpcError('timeout', 'Codex did not answer the request'))
      if (call.nonFatal === undefined) this.close()
    }
  }

  methods(): string[] {
    return this.calls.map(call => call.method)
  }

  close(): void {
    if (this.stopped) return
    this.stopped = true
    for (const call of this.held.splice(0)) call.reject(new CodexRpcError('closed', 'closed'))
    this.closed()
  }

  private take(method: string): Held[] {
    const taken = this.held.filter(call => call.method === method)
    for (const call of taken) this.held.splice(this.held.indexOf(call), 1)
    return taken
  }

  private answer(method: string, params: Json): Json {
    if (method === 'account/read') return { account: { type: 'chatgpt' } }
    if (method === 'thread/start' || method === 'thread/resume') {
      return { thread: { id: typeof params.threadId === 'string' ? params.threadId : 'main' }, model: 'gpt-test',
        approvalPolicy: 'never', sandbox: this.sandbox }
    }
    if (method === 'thread/read') {
      return { thread: { id: params.threadId, status: { type: this.reads.shift() ?? 'idle' } } }
    }
    if (method === 'thread/turns/list') {
      const head = this.heads.shift()
      return { data: head ? [head] : [], nextCursor: null }
    }
    if (method === 'turn/start') return this.starts.shift() ?? { turn: { id: 'turn-' + ++this.turns } }
    return {}
  }
}

interface Internals {
  rpc: unknown
  receive(event: CodexEvent): void
  rpcClosed(): void
}

function fixture(rpc: ScriptRpc, at?: string) {
  const cwd = at ?? mkdtempSync(join(tmpdir(), 'krot-gate-session-'))
  if (!at) dirs.push(cwd)
  let closes = 0
  const warnings: string[] = []
  const admissible: number[] = []
  const session = new CodexSession({
    cwd, stateFile: join(cwd, 'thread.json'), env: process.env, sandbox: 'danger-full-access',
    command: [process.execPath, join(import.meta.dir, 'fake-app-server.ts'), 'chatgpt'],
    onWarning: message => warnings.push(message),
    onAdmissible: () => admissible.push(Date.now()),
  }, () => { closes += 1 })
  sessions.push(session)
  const internals = session as unknown as Internals & { rpc: { close(): void } }
  internals.rpc.close()
  closes = 0
  internals.rpc = rpc
  rpc.closed = () => internals.rpcClosed()
  const emit = (method: string, params: Json) => internals.receive({ method, params })
  const started = (turnId: string) => emit('turn/started', { threadId: 'main', turn: { id: turnId } })
  const complete = (turnId: string, text = 'done', status = 'completed') => {
    emit('item/completed', { threadId: 'main', turnId, item: { type: 'agentMessage', phase: 'final_answer', text } })
    emit('turn/completed', { threadId: 'main', turn: { id: turnId, status } })
  }
  return { session, emit, started, complete, cwd, warnings, admissible, closes: () => closes,
    record: () => JSON.parse(readFileSync(join(cwd, 'codex-turn-gate.json'), 'utf8')) as Json }
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 2))
  expect(check()).toBe(true)
}

const count = (rpc: ScriptRpc, method: string) => rpc.methods().filter(item => item === method).length

test('R-sol-1 a callback that throws after turn/start was acknowledged sends no thread/settings/update and keeps the main thread an agent\'s', async () => {
  const rpc = new ScriptRpc()
  const { session, complete, warnings } = fixture(rpc)
  const forward = session.run('forwarded post', [], () => { throw new Error('inbox persistence failed') }, { untrusted: true })
  await until(() => count(rpc, 'turn/start') === 1)
  await until(() => warnings.some(message => message.includes('inbox persistence failed')))
  expect(rpc.methods()).not.toContain('thread/settings/update')
  expect(session.threadRole('main')).toBe('agent')
  await expect(session.run('another forward', [], undefined, { untrusted: true })).rejects.toBeInstanceOf(TurnRefusedError)
  await expect(session.run('owner words')).rejects.toBeInstanceOf(TurnRefusedError)
  expect(count(rpc, 'turn/start')).toBe(1)
  complete('turn-1')
  expect((await forward).status).toBe('completed')
  await until(() => count(rpc, 'thread/settings/update') === 1)
  expect(session.threadRole('main')).toBe('owner')
})

test('R-opus-3 turn/start that returns no turn id never restores the owner mode until the thread is verified idle', async () => {
  // Codex says the thread runs a turn: the gate binds it with the recorded (untrusted) role.
  const rpc = new ScriptRpc()
  rpc.starts.push({})
  const { session, complete } = fixture(rpc)
  const forward = session.run('forwarded post', [], undefined, { untrusted: true })
  rpc.reads.push('idle', 'active')
  rpc.heads.push({ id: 'u9', status: 'inProgress' })
  await until(() => session.isUntrustedTurn('main', 'u9'))
  expect(rpc.methods()).not.toContain('thread/settings/update')
  expect(session.threadRole('main')).toBe('agent')
  complete('u9')
  expect((await forward).status).toBe('completed')
  await until(() => count(rpc, 'thread/settings/update') === 1)

  // Codex says the thread is idle: the start settles failed, then (and only then) the mode is restored.
  const idle = new ScriptRpc()
  idle.starts.push({ turn: {} })
  const second = fixture(idle)
  const result = await second.session.run('forwarded post', [], undefined, { untrusted: true })
  expect(result.status).toBe('failed')
  const methods = idle.methods()
  expect(methods.slice(methods.indexOf('turn/start'))).toEqual(['turn/start', 'thread/read', 'thread/settings/update'])
})

test('R-opus-4 a goal turn\'s turn/started and turn/completed that arrive before the untrusted turn\'s response neither bind nor end it', async () => {
  const rpc = new ScriptRpc()
  rpc.hold.add('turn/start')
  const { session, started, complete } = fixture(rpc)
  const forward = session.run('forwarded post', [], undefined, { untrusted: true })
  await until(() => rpc.held.length === 1)
  started('g1')
  complete('g1', 'goal text')
  rpc.release('turn/start', { turn: { id: 'u1' } })
  await until(() => session.isUntrustedTurn('main', 'u1'))
  let settled = false
  void forward.then(() => { settled = true })
  await Bun.sleep(5)
  expect(settled).toBe(false)
  expect(rpc.methods()).not.toContain('thread/settings/update')
  complete('u1', 'forward answer')
  expect(await forward).toEqual({ status: 'completed', text: 'forward answer' })
  await until(() => count(rpc, 'thread/settings/update') === 1)
})

test('R-D7 an untrusted start is not sent while Codex runs a turn it started from a late owner steer', async () => {
  const rpc = new ScriptRpc()
  const { session, complete } = fixture(rpc)
  const owner = session.run('owner task')
  await until(() => session.steerableTurn === 'turn-1')
  expect(await session.steer('one more thing', 7)).toBe(true)
  complete('turn-1')
  await owner
  // Codex took the late steer as pending input and started a turn right after: the preflight read sees it.
  rpc.reads.push('active', 'active')
  rpc.heads.push({ id: 'p1', status: 'inProgress' })
  await expect(session.run('forwarded post', [], undefined, { untrusted: true }))
    .rejects.toMatchObject({ reason: 'thread-not-idle' })
  expect(count(rpc, 'turn/start')).toBe(1)
  // The verify binds that turn as the owner's (T26); the forward waits until it has ended.
  await until(() => session.steerableTurn === 'p1')
  expect(session.threadRole('main')).toBe('owner')
  await expect(session.run('forwarded post', [], undefined, { untrusted: true })).rejects.toBeInstanceOf(TurnRefusedError)
  complete('p1')
  await until(() => !session.isRunning)
  const forward = session.run('forwarded post', [], undefined, { untrusted: true })
  await until(() => count(rpc, 'turn/start') === 2)
  expect(rpc.calls.filter(call => call.method === 'turn/start')[1]!.params)
    .toMatchObject({ sandboxPolicy: { type: 'readOnly', networkAccess: false } })
  complete('turn-2')
  await forward
})

test('T07/T08 session: every start reads the thread first and records the turn before turn/start', async () => {
  const rpc = new ScriptRpc()
  rpc.hold.add('turn/start')
  const { session, record, complete } = fixture(rpc)
  const forward = session.run('forwarded post', [], undefined, { untrusted: true })
  await until(() => rpc.held.length === 1)
  const methods = rpc.methods()
  expect(methods.indexOf('thread/read')).toBeLessThan(methods.indexOf('turn/start'))
  expect(rpc.calls.find(call => call.method === 'thread/read')!.params).toEqual({ threadId: 'main', includeTurns: false })
  // Write-ahead: the record says restricted before the start is answered.
  expect(record()).toEqual({ v: 1, thread: 'main', mode: 'restricted', turn: { role: 'untrusted', source: 'forward' } })
  rpc.release('turn/start')
  await until(() => session.isUntrustedTurn('main', 'turn-1'))
  expect(record()).toMatchObject({ turn: { id: 'turn-1' } })
  complete('turn-1')
  await forward
  await until(() => !session.isRunning)
  expect(record()).toEqual({ v: 1, thread: 'main', mode: 'owner' })
})

test('T09 session: a preflight that sees a running turn refuses without turn/start', async () => {
  const rpc = new ScriptRpc()
  const { session } = fixture(rpc)
  await session.attachGoalThread()
  rpc.reads.push('active')
  await expect(session.run('owner words')).rejects.toMatchObject({ reason: 'thread-not-idle' })
  expect(rpc.methods()).not.toContain('turn/start')
})

test('T10/T11 session: a turn that completes before its turn/start response is settled once the response binds it', async () => {
  const rpc = new ScriptRpc()
  rpc.hold.add('turn/start')
  const { session, started, complete } = fixture(rpc)
  const owner = session.run('owner words')
  await until(() => rpc.held.length === 1)
  started('o1')
  complete('o1', 'quick answer')
  rpc.release('turn/start', { turn: { id: 'o1' } })
  expect(await owner).toEqual({ status: 'completed', text: 'quick answer' })
})

test('T14 session: a refused untrusted turn/start fails the turn and restores; a refused owner start does not', async () => {
  const rpc = new ScriptRpc()
  rpc.hold.add('turn/start')
  const { session } = fixture(rpc)
  const forward = session.run('forwarded post', [], undefined, { untrusted: true })
  await until(() => rpc.held.length === 1)
  rpc.refuse('turn/start')
  expect((await forward).status).toBe('failed')
  await until(() => count(rpc, 'thread/settings/update') === 1)
  await until(() => !session.isRunning)
  const owner = session.run('owner words')
  await until(() => rpc.held.length === 1)
  rpc.refuse('turn/start')
  expect((await owner).status).toBe('failed')
  expect(count(rpc, 'thread/settings/update')).toBe(1)
})

test('T15/T17 session: an owner turn ends only on its own turn/completed', async () => {
  const rpc = new ScriptRpc()
  const { session, complete, emit } = fixture(rpc)
  const owner = session.run('owner words')
  await until(() => session.steerableTurn === 'turn-1')
  emit('turn/completed', { threadId: 'main', turn: { id: 'other', status: 'completed' } })
  let settled = false
  void owner.then(() => { settled = true })
  await Bun.sleep(5)
  expect(settled).toBe(false)
  complete('turn-1', 'answer')
  expect(await owner).toEqual({ status: 'completed', text: 'answer' })
  expect(rpc.methods()).not.toContain('thread/settings/update')
})

test('T16 session: an untrusted turn\'s end sends one restore and admits nothing until it answers', async () => {
  const rpc = new ScriptRpc()
  rpc.hold.add('thread/settings/update')
  const { session, complete, admissible } = fixture(rpc)
  const forward = session.run('forwarded post', [], undefined, { untrusted: true })
  await until(() => session.isUntrustedTurn('main', 'turn-1'))
  complete('turn-1')
  await forward
  await until(() => rpc.held.length === 1)
  const before = admissible.length
  expect(session.isRunning).toBe(true)
  expect(session.threadRole('main')).toBe('agent')
  await expect(session.run('owner words')).rejects.toMatchObject({ reason: 'transition' })
  rpc.release('thread/settings/update')
  await until(() => !session.isRunning)
  expect(admissible.length).toBe(before + 1)
  expect(session.threadRole('main')).toBe('owner')
  expect(existsSync(join(String(dirs.at(-1)), 'codex-turn-gate.json'))).toBe(true)
})

test('R-sol-2 a restore that gets no answer admits no turn and closes the connection', async () => {
  const rpc = new ScriptRpc()
  rpc.hold.add('thread/settings/update')
  const { session, complete, closes } = fixture(rpc)
  const forward = session.run('forwarded post', [], undefined, { untrusted: true })
  await until(() => session.isUntrustedTurn('main', 'turn-1'))
  complete('turn-1')
  await forward
  await until(() => rpc.held.length === 1)
  // The restore is a state-changing RPC: it has no private timeout, only the fatal one of rpc.ts.
  expect(rpc.held[0]!.nonFatal).toBeUndefined()
  await expect(session.run('forwarded post', [], undefined, { untrusted: true })).rejects.toMatchObject({ reason: 'transition' })
  expect(count(rpc, 'turn/start')).toBe(1)
  rpc.timeout('thread/settings/update')
  expect(closes()).toBe(1)
  await expect(session.run('owner words')).rejects.toBeInstanceOf(TurnRefusedError)
  expect(count(rpc, 'turn/start')).toBe(1)
  expect(session.threadRole('main')).toBe('agent')
})

test('T18/T19 session: /goal restores first and fails clearly when the restore is refused; a goal waits for the restore', async () => {
  const rpc = new ScriptRpc()
  rpc.hold.add('thread/settings/update')
  const { session, complete } = fixture(rpc)
  const forward = session.run('forwarded post', [], undefined, { untrusted: true })
  await until(() => session.isUntrustedTurn('main', 'turn-1'))
  complete('turn-1')
  await forward
  await until(() => rpc.held.length === 1)
  // /goal during the restore is refused (T35), not queued behind it.
  await expect(session.setGoal('main', 'active', 'Ship it')).rejects.toBeInstanceOf(TurnRefusedError)
  rpc.refuse('thread/settings/update')
  await until(() => !session.isRunning)
  // The restore is refused again: no goal.
  const goal = session.setGoal('main', 'active', 'Ship it')
  await until(() => rpc.held.length === 1)
  rpc.refuse('thread/settings/update')
  await expect(goal).rejects.toMatchObject({ reason: 'restore-refused' })
  expect(rpc.methods()).not.toContain('thread/goal/set')
  // Accepted: the goal follows the restore.
  const next = session.setGoal('main', 'active', 'Ship it')
  await until(() => rpc.held.length === 1)
  expect(rpc.methods()).not.toContain('thread/goal/set')
  rpc.release('thread/settings/update')
  await next
  const methods = rpc.methods()
  expect(methods.slice(-2)).toEqual(['thread/settings/update', 'thread/goal/set'])
  expect(session.goalActive).toBe(true)
})

test('R-restart a restart during an untrusted turn keeps the restriction: direct mode restores after a verified idle thread, relay mode waits for the turn', async () => {
  for (const relay of [false, true]) {
    const first = new ScriptRpc()
    const before = fixture(first)
    const forward = before.session.run('forwarded post', [], undefined, { untrusted: true })
    await until(() => before.session.isUntrustedTurn('main', 'turn-1'))
    void forward.catch(() => undefined)
    // The process dies mid-turn; the record still says restricted with this turn.
    first.close()
    expect(before.record()).toEqual({ v: 1, thread: 'main', mode: 'restricted',
      turn: { role: 'untrusted', source: 'forward', id: 'turn-1' } })
    // The next process resumes the same thread. Direct: Codex died with the bridge, the thread is not loaded and
    // the cold resume reports the restricted mode. Relay: the daemon still runs the turn.
    const second = new ScriptRpc({ type: 'readOnly', networkAccess: false })
    if (relay) {
      second.reads.push('active')
      second.heads.push({ id: 'turn-1', status: 'inProgress' })
    } else {
      second.reads.push('notLoaded')
    }
    const after = fixture(second, before.cwd)
    expect(after.session.threadRole('main')).toBe('agent')
    await after.session.connectMain()
    const methods = second.methods()
    expect(methods.slice(0, 2)).toEqual(['thread/resume', 'thread/read'])
    expect(methods).not.toContain('turn/start')
    if (!relay) {
      // One restore before anything is admitted; then the owner's thread is the owner's again.
      expect(count(second, 'thread/settings/update')).toBe(1)
      await until(() => !after.session.isRunning)
      expect(after.session.threadRole('main')).toBe('owner')
      expect(after.record()).toEqual({ v: 1, thread: 'main', mode: 'owner' })
    } else {
      expect(count(second, 'thread/settings/update')).toBe(0)
      expect(after.session.isUntrustedTurn('main', 'turn-1')).toBe(true)
      expect(after.session.threadRole('main')).toBe('agent')
      await expect(after.session.run('owner words')).rejects.toBeInstanceOf(TurnRefusedError)
      after.complete('turn-1')
      await until(() => count(second, 'thread/settings/update') === 1)
      await until(() => !after.session.isRunning)
      expect(after.session.threadRole('main')).toBe('owner')
    }
    expect(await after.session.previousTurnIdle()).toBe(true)
  }
})

function notifying(rpc: ScriptRpc) {
  const alerts: string[] = []
  const observed: Array<{ source: string; text: string; status: string }> = []
  const goals: boolean[] = []
  const state = fixture(rpc)
  const settings = (state.session as unknown as { settings: Record<string, unknown> }).settings
  settings.onGateAlert = (code: string) => alerts.push(code)
  settings.onObservedResult = (_thread: string, result: { text: string; status: string }, source: string) =>
    observed.push({ source, text: result.text, status: result.status })
  settings.onGoalChange = (active: boolean) => goals.push(active)
  return { ...state, alerts, observed, goals }
}

test('T41 session: a goal that turns active during an untrusted turn is paused and the owner is told', async () => {
  const rpc = new ScriptRpc()
  const { session, emit, complete, alerts, goals } = notifying(rpc)
  const forward = session.run('forwarded post', [], undefined, { untrusted: true })
  await until(() => session.isUntrustedTurn('main', 'turn-1'))
  emit('thread/goal/updated', { threadId: 'main', goal: { status: 'active', objective: 'x' } })
  await until(() => rpc.methods().includes('thread/goal/set'))
  expect(rpc.calls.find(call => call.method === 'thread/goal/set')!.params).toMatchObject({ threadId: 'main', status: 'paused' })
  expect(alerts).toEqual(['goal-from-untrusted-turn'])
  expect(session.goalActive).toBe(true)
  expect(goals).toEqual([true])
  complete('turn-1')
  await forward
})

test('T37 session: owner settings observed during an untrusted turn interrupt it and alert the owner', async () => {
  const rpc = new ScriptRpc()
  const { session, emit, complete, alerts } = notifying(rpc)
  const forward = session.run('forwarded post', [], undefined, { untrusted: true })
  await until(() => session.isUntrustedTurn('main', 'turn-1'))
  emit('thread/settings/updated', { threadId: 'main',
    threadSettings: { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } } })
  await until(() => rpc.methods().includes('turn/interrupt'))
  expect(alerts).toEqual(['mode-drift'])
  expect(session.threadRole('main')).toBe('agent')
  complete('turn-1', 'stopped', 'interrupted')
  await forward
  await until(() => rpc.methods().includes('thread/settings/update'))
})

test('T36 session: the goal hold follows thread/goal/updated and its end drains the queue', async () => {
  const rpc = new ScriptRpc()
  const { session, emit, admissible, goals } = notifying(rpc)
  await session.setGoal((await session.attachGoalThread()), 'active', 'Ship it')
  expect(session.goalActive).toBe(true)
  await expect(session.run('owner words')).rejects.toMatchObject({ reason: 'goal' })
  const before = admissible.length
  emit('thread/goal/updated', { threadId: 'main', goal: { status: 'complete' } })
  expect(session.goalActive).toBe(false)
  expect(goals).toEqual([true, false])
  expect(admissible.length).toBe(before + 1)
})

test('T26 session: the answer of a turn Codex starts from a late owner steer is delivered to the owner', async () => {
  const rpc = new ScriptRpc()
  const { session, started, complete, observed } = notifying(rpc)
  const owner = session.run('owner task')
  await until(() => session.steerableTurn === 'turn-1')
  expect(await session.steer('and also this', 9)).toBe(true)
  complete('turn-1', 'first answer')
  expect((await owner).text).toBe('first answer')
  started('p1')
  expect(session.threadRole('main')).toBe('owner')
  expect(session.steerableTurn).toBe('p1')
  complete('p1', 'answer to the late steer')
  expect(observed).toEqual([{ source: 'pending-input', text: 'answer to the late steer', status: 'completed' }])
})

test('T25 session: a goal turn is the owner\'s and its result goes to the goal delivery', async () => {
  const rpc = new ScriptRpc()
  const { session, started, complete, observed } = notifying(rpc)
  const results: string[] = []
  const settings = (session as unknown as { settings: Record<string, unknown> }).settings
  settings.onGoalResult = (_thread: string, result: { text: string }) => results.push(result.text)
  await session.setGoal((await session.attachGoalThread()), 'active', 'Ship it')
  started('g1')
  expect(session.threadRole('main')).toBe('owner')
  complete('g1', 'goal done')
  expect(results).toEqual(['goal done'])
  expect(observed).toEqual([])
})

test('session: the close of the connection never ends a main-thread turn (D4)', async () => {
  const rpc = new ScriptRpc()
  const { session, closes } = fixture(rpc)
  const forward = session.run('forwarded post', [], undefined, { untrusted: true })
  await until(() => session.isUntrustedTurn('main', 'turn-1'))
  let settled = false
  void forward.then(() => { settled = true }, () => { settled = true })
  rpc.close()
  await Bun.sleep(5)
  expect(settled).toBe(false)
  expect(closes()).toBe(1)
  expect(rpc.methods()).not.toContain('thread/settings/update')
  expect(session.threadRole('main')).toBe('agent')
})
