import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CodexRpcError, type CodexEvent, type CodexRpc, type Json } from '../../src/codex/rpc.js'
import { withoutForeignReply } from '../../src/codex/busy-routing.js'
import { CodexInbox } from '../../src/codex/inbox.js'
import { ownerProvenance } from '../../src/codex/provenance.js'
import { requeueRefused } from '../../src/codex/queued-turn.js'
import { CodexSession, TurnRefusedError } from '../../src/codex/session.js'
import { classifyTurn, legacyOwnerOrigin, ownerOrigin } from '../../src/codex/turn-origin.js'

// CodexSession driven through the turn gate (docs/design/turn-roles.md) against an in-memory app-server.

const dirs: string[] = []
const sessions: CodexSession[] = []

afterEach(() => {
  for (const session of sessions.splice(0)) session.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type Deadline = Parameters<CodexRpc['request']>[2]
type Call = { method: string; params: Json; nonFatal: Deadline }
type Held = { method: string; nonFatal: Deadline; resolve: (value: Json) => void; reject: (error: Error) => void }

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

  request(method: string, params: Json, nonFatal?: Deadline): Promise<Json> {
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
      if (typeof call.nonFatal === 'object') {
        this.held.push(call)
        call.nonFatal.onTimeout()
        continue
      }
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
    if (method === 'turn/steer') return { turnId: params.expectedTurnId }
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

async function until(check: () => boolean, attempts = 200): Promise<void> {
  for (let i = 0; i < attempts && !check(); i++) await new Promise(resolve => setTimeout(resolve, 2))
  expect(check()).toBe(true)
}

const count = (rpc: ScriptRpc, method: string) => rpc.methods().filter(item => item === method).length

test('R-sol-1 a callback that throws after turn/start was acknowledged never ends the turn; the thread stays the foreign turn\'s', async () => {
  const rpc = new ScriptRpc()
  const { session, complete, warnings } = fixture(rpc)
  const forward = session.run('forwarded post', [], () => { throw new Error('inbox persistence failed') }, { untrusted: true })
  await until(() => count(rpc, 'turn/start') === 1)
  await until(() => warnings.some(message => message.includes('inbox persistence failed')))
  expect(session.threadRole('main')).toBe('agent')
  await expect(session.run('another forward', [], undefined, { untrusted: true })).rejects.toBeInstanceOf(TurnRefusedError)
  await expect(session.run('owner words')).rejects.toBeInstanceOf(TurnRefusedError)
  expect(count(rpc, 'turn/start')).toBe(1)
  complete('turn-1')
  expect((await forward).status).toBe('completed')
  await until(() => !session.isRunning)
  expect(session.threadRole('main')).toBe('owner')
  expect(rpc.methods()).not.toContain('thread/settings/update')
})

test('R-opus-3 turn/start that returns no turn id on a thread Codex then reports idle fails the start and admits the queue', async () => {
  const idle = new ScriptRpc()
  idle.starts.push({ turn: {} })
  const second = fixture(idle)
  const result = await second.session.run('forwarded post', [], undefined, { untrusted: true })
  expect(result.status).toBe('failed')
  const methods = idle.methods()
  expect(methods.slice(methods.indexOf('turn/start'))).toEqual(['turn/start', 'thread/read'])
  await until(() => !second.session.isRunning)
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
  complete('u1', 'forward answer')
  expect(await forward).toEqual({ status: 'completed', text: 'forward answer' })
  await until(() => !session.isRunning)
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
    .toMatchObject({ sandboxPolicy: { type: 'dangerFullAccess' } })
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
  // Write-ahead: the record names the foreign turn before the start is answered.
  expect(record()).toEqual({ v: 1, thread: 'main', turn: { role: 'untrusted', source: 'forward' } })
  rpc.release('turn/start')
  await until(() => session.isUntrustedTurn('main', 'turn-1'))
  expect(record()).toMatchObject({ turn: { id: 'turn-1' } })
  complete('turn-1')
  await forward
  await until(() => !session.isRunning)
  expect(record()).toEqual({ v: 1, thread: 'main' })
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

test('T14 session: a refused turn/start fails the turn and the thread is idle again, a foreign start and an owner one alike', async () => {
  const rpc = new ScriptRpc()
  rpc.hold.add('turn/start')
  const { session } = fixture(rpc)
  const forward = session.run('forwarded post', [], undefined, { untrusted: true })
  await until(() => rpc.held.length === 1)
  rpc.refuse('turn/start')
  expect((await forward).status).toBe('failed')
  expect(session.isRunning).toBe(false)
  const owner = session.run('owner words')
  await until(() => rpc.held.length === 1)
  rpc.refuse('turn/start')
  expect((await owner).status).toBe('failed')
  expect(session.isRunning).toBe(false)
  expect(rpc.methods()).not.toContain('thread/settings/update')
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

test('R-restart a restart during a foreign turn keeps its role: direct mode admits after a verified idle thread, relay mode waits for the turn', async () => {
  for (const relay of [false, true]) {
    const first = new ScriptRpc()
    const before = fixture(first)
    const forward = before.session.run('forwarded post', [], undefined, { untrusted: true })
    await until(() => before.session.isUntrustedTurn('main', 'turn-1'))
    void forward.catch(() => undefined)
    // The process dies mid-turn; the record still names this foreign turn.
    first.close()
    expect(before.record()).toEqual({ v: 1, thread: 'main', turn: { role: 'untrusted', source: 'forward', id: 'turn-1' } })
    // The next process resumes the same thread. Direct: Codex died with the bridge, the thread is not loaded.
    // Relay: the daemon still runs the turn.
    const second = new ScriptRpc()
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
      await until(() => !after.session.isRunning)
      expect(after.session.threadRole('main')).toBe('owner')
      expect(after.record()).toEqual({ v: 1, thread: 'main' })
    } else {
      expect(after.session.isUntrustedTurn('main', 'turn-1')).toBe(true)
      expect(after.session.threadRole('main')).toBe('agent')
      await expect(after.session.run('owner words')).rejects.toBeInstanceOf(TurnRefusedError)
      after.complete('turn-1')
      await until(() => !after.session.isRunning)
      expect(after.session.threadRole('main')).toBe('owner')
    }
    expect(second.methods()).not.toContain('thread/settings/update')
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

test('T36 session: a goal that turns active during a foreign turn is held like any goal; the bridge neither pauses it nor alerts', async () => {
  // Accepted residual risk (turn-roles.md 0): foreign text runs with the owner's tools, a goal it creates included.
  const rpc = new ScriptRpc()
  const { session, emit, complete, alerts, goals } = notifying(rpc)
  const forward = session.run('forwarded post', [], undefined, { untrusted: true })
  await until(() => session.isUntrustedTurn('main', 'turn-1'))
  emit('thread/goal/updated', { threadId: 'main', goal: { status: 'active', objective: 'x' } })
  expect(session.goalActive).toBe(true)
  expect(goals).toEqual([true])
  complete('turn-1')
  await forward
  expect(rpc.methods()).not.toContain('thread/goal/set')
  expect(alerts).toEqual([])
  // The hold keeps the queue back until Codex says the goal is over.
  await expect(session.run('owner words')).rejects.toMatchObject({ reason: 'goal' })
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

test('one mode: forward, wake and owner turns and /goal all run in the owner\'s mode; no settings update is ever sent', async () => {
  const rpc = new ScriptRpc()
  const { session, complete, admissible } = fixture(rpc)
  const forward = session.run('forwarded post', [], undefined, { untrusted: true, source: 'forward' })
  await until(() => count(rpc, 'turn/start') === 1)
  complete('turn-1')
  await forward
  // The foreign turn's end admits the queue at once: no transition is left to wait for.
  expect(session.isRunning).toBe(false)
  expect(admissible.length).toBeGreaterThan(0)
  const owner = session.run('owner words')
  await until(() => count(rpc, 'turn/start') === 2)
  complete('turn-2')
  await owner
  const wake = session.run('subagent finished', [], undefined, { untrusted: true, source: 'wake' })
  await until(() => count(rpc, 'turn/start') === 3)
  complete('turn-3')
  await wake
  await session.setGoal('main', 'active', 'Ship the release')
  expect(session.goalActive).toBe(true)
  for (const start of rpc.calls.filter(call => call.method === 'turn/start')) {
    expect(start.params).toMatchObject({ approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } })
  }
  expect(rpc.methods()).not.toContain('thread/settings/update')
  expect(count(rpc, 'thread/goal/set')).toBe(1)
})

test('review session.ts:835 a stale verify read never answers a later read of the thread', async () => {
  const rpc = new ScriptRpc()
  const { session, complete } = fixture(rpc)
  const first = session.run('owner words')
  await until(() => session.steerableTurn === 'turn-1')
  // /stop, and Codex refuses the interrupt: the gate verifies the thread; that read's answer is held.
  rpc.hold.add('turn/interrupt')
  rpc.hold.add('thread/read')
  await session.stop()
  rpc.refuse('turn/interrupt')
  await until(() => rpc.held.some(call => call.method === 'thread/read'))
  const stale = rpc.held.find(call => call.method === 'thread/read')!
  // The turn ends meanwhile; the next start sends its own preflight read (held too).
  complete('turn-1', 'stopped', 'interrupted')
  await first
  const second = session.run('next owner words')
  await until(() => rpc.held.filter(call => call.method === 'thread/read').length === 2)
  // The earlier verification's "idle" arrives now: it must not count as the new start's preflight.
  rpc.held.splice(rpc.held.indexOf(stale), 1)
  stale.resolve({ thread: { id: 'main', status: { type: 'idle' } } })
  await Bun.sleep(10)
  expect(count(rpc, 'turn/start')).toBe(1)
  rpc.hold.delete('thread/read')
  rpc.release('thread/read', { thread: { id: 'main', status: { type: 'idle' } } })
  await until(() => count(rpc, 'turn/start') === 2)
  complete('turn-2')
  expect((await second).status).toBe('completed')
})

test('review thread-gate.ts:360 a turn/start without an id never binds a head it did not see start', async () => {
  const rpc = new ScriptRpc()
  rpc.starts.push({})
  const { session, complete } = fixture(rpc)
  // Codex reports another turn as the head; this start never saw it start after the send.
  rpc.reads.push('idle', 'active')
  rpc.heads.push({ id: 'x9', status: 'inProgress' })
  let result: { status: string; text: string } | undefined
  void session.run('owner words').then(value => { result = value })
  await until(() => count(rpc, 'thread/turns/list') === 1)
  await Bun.sleep(5)
  // The owner request is not that turn: it ends as failed at once, and x9 is nobody's owner turn.
  expect(result).toEqual({ status: 'failed', text: '' })
  expect(session.steerableTurn).toBeUndefined()
  expect(session.isRunning).toBe(true)
  complete('x9', 'someone else')
  await until(() => !session.isRunning)
  expect(result).toEqual({ status: 'failed', text: '' })

  // A turn that started after the send, the only new one, is the start's own even without an id in the reply.
  const own = new ScriptRpc()
  own.hold.add('turn/start')
  const second = fixture(own)
  const run = second.session.run('owner words')
  await until(() => own.held.length === 1)
  second.started('mine')
  own.release('turn/start', {})
  await until(() => second.session.steerableTurn === 'mine')
  second.complete('mine', 'answer')
  expect(await run).toEqual({ status: 'completed', text: 'answer' })
})

// Codex's own history of a turn: one userMessage item per input it took.
const historyTurn = (id: string, ...texts: string[]) => ({ id, status: 'completed',
  items: texts.map(text => ({ type: 'userMessage', content: [{ type: 'text', text }] })) })

test('review session.ts:1232 a steer whose ACK times out is reconciled by Codex history: taken once, never re-run', async () => {
  const rpc = new ScriptRpc()
  rpc.hold.add('turn/steer')
  const { session, complete } = fixture(rpc)
  const owner = session.run('owner task')
  await until(() => session.steerableTurn === 'turn-1')
  let outcome: boolean | undefined
  const steer = session.steer('one more thing', 7).then(value => { outcome = value })
  await until(() => rpc.held.length === 1)
  rpc.timeout('turn/steer')
  // No answer either way while the turn runs: the message is neither re-run nor dropped yet.
  await Bun.sleep(10)
  expect(outcome).toBeUndefined()
  // Codex's history of the turn holds the steered input: it was delivered, the bridge must not run it again.
  rpc.heads.push(historyTurn('turn-1', 'owner task', 'one more thing') as unknown as { id: string; status: string })
  complete('turn-1')
  await owner
  await steer
  expect(outcome).toBe(true)
  expect(rpc.calls.find(call => call.method === 'thread/turns/list')?.params).toEqual({
    threadId: 'main', limit: 10, itemsView: 'full', sortDirection: 'desc' })
})

for (const history of ['times out', 'omits pending input'] as const) {
  test(`972 a timed-out steer stays held when history ${history} and is delivered after a retry`, async () => {
    const rpc = new ScriptRpc()
    rpc.hold.add('turn/steer')
    rpc.hold.add('thread/turns/list')
    const { session, complete } = fixture(rpc)
    const owner = session.run('owner task')
    await until(() => session.steerableTurn === 'turn-1')
    let pending = true
    const steer = session.steer('one more thing', 7).finally(() => { pending = false })
    await until(() => rpc.held.length === 1)
    rpc.timeout('turn/steer')
    complete('turn-1')
    await owner
    await until(() => rpc.held.some(call => call.method === 'thread/turns/list'))
    if (history === 'times out') rpc.timeout('thread/turns/list')
    else rpc.release('thread/turns/list', { data: [historyTurn('turn-1', 'owner task')] })
    await Bun.sleep(10)
    expect(pending).toBe(true)
    expect(count(rpc, 'thread/turns/list')).toBe(1)
    await until(() => rpc.held.some(call => call.method === 'thread/turns/list'))
    rpc.release('thread/turns/list', { data: [historyTurn('pending-turn', 'one more thing'), historyTurn('turn-1', 'owner task')] })
    expect(await steer).toBe(true)
    expect(count(rpc, 'turn/steer')).toBe(1)
    expect(count(rpc, 'turn/start')).toBe(1)
  })
}

test('972 a correlated late steer response can settle an inconclusive history read', async () => {
  for (const accepted of [true, false]) {
    const rpc = new ScriptRpc()
    rpc.hold.add('turn/steer')
    rpc.hold.add('thread/turns/list')
    const { session, complete } = fixture(rpc)
    const owner = session.run('owner task')
    await until(() => session.steerableTurn === 'turn-1')
    const steer = session.steer('one more thing', 7).catch((error: unknown) => error)
    await until(() => rpc.held.length === 1)
    rpc.timeout('turn/steer')
    complete('turn-1')
    await owner
    await until(() => rpc.held.some(call => call.method === 'thread/turns/list'))
    rpc.release('thread/turns/list', { data: [] })
    if (accepted) {
      rpc.release('turn/steer', { turnId: 'turn-1' })
      expect(await steer).toBe(true)
    } else {
      rpc.refuse('turn/steer')
      expect(await steer).toMatchObject({ kind: 'rejected' })
    }
    expect(count(rpc, 'thread/turns/list')).toBe(1)
  }
})

// Bind the production follow-up and command callbacks without starting the Telegram poller.
const server = readFileSync(join(import.meta.dir, '../../src/codex/server.ts'), 'utf8')
function serverSection(from: string, to: string): string {
  const start = server.indexOf(from)
  const end = server.indexOf(to, start + 1)
  if (start < 0 || end < 0) throw new Error('Missing server callback: ' + from.trim())
  return server.slice(start, end)
}
const bindSteerCommands = new Function('deps', new Bun.Transpiler({ loader: 'ts' }).transformSync(`
  const { codex, inbox, drains, classifyTurn, ownerOrigin, ownerProvenance, withoutForeignReply } = deps
  const noop = () => {}
  const ownerId = 42, ownerChat = '42', bot = { botInfo: { id: 7 } }
  const stopping = false, recoveringInbox = false, recoveringGoal = false, deliveringGoal = false
  let stopEpoch = 0, resetting = false, plans = []
  const task = undefined, goalActive = false, goalStarting = undefined, cancelMedia = undefined
  const selfRestartEnabled = false, brain = { enabled: false }, brainKey = () => 'test:1'
  const followUpInstructions = '', agentChatInstructions = '', chatContext = noop
  const prepareMessages = async ([message]) => ({ kind: 'input', text: message.text, images: [] })
  const bridgeRestart = { cancel: noop }, restartHandoff = undefined
  const ownerEffects = { withdrawPendingTask: noop }, questions = { cancel: noop }, approvals = undefined
  const controls = {}, work = { hasBackground: false }, memory = undefined
  const send = async () => {}, telegram = { sendMessage: send }, hud = { updateNow: noop }
  const log = { info: noop }, commands = { accepts: () => true }
  const warnError = error => { throw error }
  const startNext = () => { if (!resetting) drains.push(codex.currentThread) }
  ${serverSection('    let liveFollowUp', '    // Owner input only:')}
  ${serverSection('    function cancelPendingBridgeRestart()', '    async function handleMemory(')}
  ${serverSection('    async function handleCommand(', '    bot.callbackQuery([HUD_PREFIX')}
  return { steerClaimed, handleCommand }
`)) as (deps: {
  codex: CodexSession; inbox: CodexInbox; drains: Array<string | null>; classifyTurn: typeof classifyTurn;
  ownerOrigin: typeof ownerOrigin; ownerProvenance: typeof ownerProvenance; withoutForeignReply: typeof withoutForeignReply;
}) => {
  steerClaimed: (messages: ReturnType<typeof ownerMessage>[], turnId: string) => Promise<void>;
  handleCommand: (name: string, args: string) => Promise<void>;
}

function ownerMessage(message_id: number, text: string) {
  return { message_id, text, date: 1, chat: { id: 42, type: 'private' as const, first_name: 'Owner' },
    from: { id: 42, is_bot: false, first_name: 'Owner' } }
}

for (const scenario of ['history omits the steer', 'history refuses every read', '/stop during the hold', '/new during the hold'] as const) {
  test(`972 releases the inbox and requeues the owner input once when ${scenario}`, async () => {
    const rpc = new ScriptRpc()
    rpc.hold.add('turn/steer')
    rpc.hold.add('thread/turns/list')
    const { session, complete, cwd } = fixture(rpc)
    const inbox = new CodexInbox(cwd, 42)
    const drains: Array<string | null> = []
    const { steerClaimed, handleCommand } = bindSteerCommands({ codex: session, inbox, drains,
      classifyTurn, ownerOrigin, ownerProvenance, withoutForeignReply })
    const owner = session.run('owner task')
    await until(() => session.steerableTurn === 'turn-1')
    const message = ownerMessage(7, 'one more thing')
    const later = ownerMessage(8, 'later owner input')
    expect(inbox.beginFollowUp(message, ownerProvenance)).toBe('accepted')
    const followUp = steerClaimed([message], 'turn-1')
    try {
      await until(() => rpc.held.some(call => call.method === 'turn/steer'))
      rpc.timeout('turn/steer')
      complete('turn-1')
      await owner
      inbox.receive(later, ownerProvenance)
      await until(() => count(rpc, 'thread/turns/list') === 1)
      expect(inbox.take()).toBeUndefined()

      if (scenario === '/stop during the hold' || scenario === '/new during the hold') {
        await handleCommand(scenario === '/stop during the hold' ? 'stop' : 'new', '')
      } else {
        for (let read = 1; read <= 4; read++) {
          await until(() => count(rpc, 'thread/turns/list') === read, 750)
          if (scenario === 'history refuses every read') rpc.refuse('thread/turns/list')
          else rpc.release('thread/turns/list', { data: [historyTurn('turn-1', 'owner task')] })
        }
      }

      const state = await Promise.race([followUp.then(() => 'released'), Bun.sleep(200).then(() => 'held')])
      expect(state).toBe('released')
      expect(count(rpc, 'thread/turns/list')).toBe(scenario.startsWith('/') ? 1 : 4)
      const deadline = rpc.calls.find(call => call.method === 'turn/steer')?.nonFatal
      expect(typeof deadline === 'object' && deadline.signal.aborted).toBe(true)
      expect(drains.length).toBeGreaterThan(0)
      expect(drains.every(thread => thread === (scenario === '/new during the hold' ? null : 'main'))).toBe(true)
      const saved = new CodexInbox(cwd, 42)
      expect(saved.uncertainFollowUp).toBeUndefined()
      expect(saved.take()).toEqual([message])
      saved.finish(message.message_id)
      expect(saved.take()).toEqual([later])
      saved.finish(later.message_id)
      expect(saved.take()).toBeUndefined()
    } finally {
      rpc.close()
      await followUp
    }
  })
}

test('972 a failed inbox sent-marker write prevents turn/start and permits a safe retry', async () => {
  const rpc = new ScriptRpc()
  rpc.hold.add('turn/start')
  const { session, complete, cwd, warnings } = fixture(rpc)
  const inbox = new CodexInbox(cwd, 42)
  const id = 5
  const message = { message_id: id, date: 1, text: 'owner task', chat: { id: 42, type: 'private' as const, first_name: 'Owner' },
    from: { id: 42, is_bot: false, first_name: 'Owner' } }
  inbox.receive(message, ownerProvenance)
  inbox.take()
  inbox.start(id, legacyOwnerOrigin(id))
  const file = join(cwd, 'codex-inbox.json')
  const backup = file + '.backup'
  const attempt = session.run(message.text, [], undefined, { onSend: () => {
    // Let the real atomic write fail at rename while the previous inbox remains intact.
    renameSync(file, backup)
    mkdirSync(file)
    try { inbox.sendingTurn(id) } finally {
      rmdirSync(file)
      renameSync(backup, file)
    }
  } }).catch((error: unknown) => error)
  await until(() => warnings.some(message => message.includes('Could not mark a turn as sent')))
  expect(new CodexInbox(cwd, 42).active?.outcome).toEqual({ stage: 'running', notSent: true })
  expect(count(rpc, 'turn/start')).toBe(0)
  const refusal = await attempt
  expect(refusal).toMatchObject({ reason: 'persist' })
  expect(requeueRefused(inbox, id, refusal)?.reason).toBe('persist')
  expect(inbox.take()?.[0]?.message_id).toBe(id)
  inbox.start(id, legacyOwnerOrigin(id))
  rpc.hold.delete('turn/start')
  const retry = session.run(message.text, [], undefined, { onSend: () => inbox.sendingTurn(id) })
  await until(() => session.steerableTurn === 'turn-1')
  const recovered = new CodexInbox(cwd, 42)
  recovered.retryClaim()
  expect(recovered.isQueued(id)).toBe(false)
  expect(count(rpc, 'turn/start')).toBe(1)
  complete('turn-1')
  await retry
})

test('review server.ts:2907 session: onSend runs right before turn/start, never for a start the preflight refused', async () => {
  const rpc = new ScriptRpc()
  const { session, complete } = fixture(rpc)
  const marks: string[] = []
  rpc.reads.push('active', 'active')
  rpc.heads.push({ id: 'x1', status: 'inProgress' })
  await expect(session.run('busy thread', [], undefined, { onSend: () => marks.push('refused') }))
    .rejects.toMatchObject({ reason: 'thread-not-idle' })
  expect(marks).toEqual([])
  // The verify read binds the running turn; it ends, and the thread admits again.
  await until(() => count(rpc, 'thread/turns/list') === 1)
  await Bun.sleep(5)
  complete('x1')
  await until(() => !session.isRunning)
  const owner = session.run('owner task', [], undefined, { onSend: () => marks.push('sent:' + count(rpc, 'turn/start')) })
  await until(() => session.steerableTurn !== undefined)
  expect(marks).toEqual(['sent:0'])
  complete(session.steerableTurn!)
  await owner
})
