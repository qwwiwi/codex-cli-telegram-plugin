import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Message } from 'grammy/types'
import { CodexInbox } from '../../src/codex/inbox.js'
import { agentProvenance, agentTurnInstructions, agentLabel } from '../../src/codex/provenance.js'
import { CodexSession } from '../../src/codex/session.js'
import {
  SUBAGENT_WAKE_AGENT, SUBAGENT_WAKE_PREFIX, isSubagentWake, recoveredWakeReply, silentWakeReply, subagentWakeMessage,
} from '../../src/codex/subagent-wake.js'
import { classifyTurn, ownerOrigin, parseTurnOrigin } from '../../src/codex/turn-origin.js'

// Single session S3b (docs/design/single-session.md): Codex 0.172.0 puts a finished v2 subagent's final answer
// into the parent's mailbox but starts no parent turn (wake_on_agent_messages is UnderDevelopment, off). When a
// subagent of the main thread finishes while the main thread is idle, the bridge starts one main-thread turn with
// a marked service input, so Codex itself reports the result.

// Production server callbacks bound without a Telegram poller.
const server = readFileSync(join(import.meta.dir, '../../src/codex/server.ts'), 'utf8')
function section(start: string, end: string): string {
  const from = server.indexOf(start)
  const to = server.indexOf(end, from + start.length)
  if (from < 0 || to < 0) throw new Error('Could not locate ' + start.trim())
  return server.slice(from, to)
}

type Finished = { threadId: string; turnId?: string; path?: string; status: string }

function fakeSession(onSubagentFinished: (event: Finished) => boolean | void) {
  const root = mkdtempSync(join(tmpdir(), 'krot-wake-'))
  const stateFile = join(root, 'thread.json')
  writeFileSync(stateFile, JSON.stringify('main'))
  const session = new CodexSession({
    cwd: root, stateFile, env: process.env,
    command: [process.execPath, join(import.meta.dir, 'fake-app-server.ts'), 'chatgpt'],
    onSubagentFinished,
  }, () => {})
  const requests: string[] = []
  const calls: Array<{ method: string; params: unknown }> = []
  const internals = session as unknown as { rpc: { close(): void; request: unknown }; receive(event: unknown): void }
  internals.rpc.close()
  internals.rpc = {
    close: () => {},
    request: async (method: string, params: { threadId?: string }) => {
      requests.push(method)
      calls.push({ method, params })
      if (method === 'thread/resume') return { thread: { id: 'main' }, model: 'gpt-test' }
      // The turn gate reads the main thread before every start (turn-roles.md T07).
      if (method === 'thread/read' && params.threadId === 'main') return { thread: { id: 'main', status: { type: 'idle' } } }
      if (method === 'turn/start') return { turn: { id: 'main-turn-' + requests.filter(item => item === 'turn/start').length } }
      return {}
    },
  }
  const emit = (method: string, params: Record<string, unknown>) => internals.receive({ method, params })
  return { session, emit, requests, calls, close: () => { session.close(); rmSync(root, { recursive: true, force: true }) } }
}

const spawned = (turnId: string, child: string) => ({ threadId: 'main', turnId, item: {
  type: 'subAgentActivity', id: 'a-' + child, kind: 'started', agentThreadId: child, agentPath: 'research/report' } })

test('[R03] S3b: a subagent that finishes after its main turn ended reports once, with its thread and task path', async () => {
  const finished: Finished[] = []
  const { session, emit, close } = fakeSession(event => { finished.push(event) })
  try {
    const turn = session.run('Сделай большой отчёт')
    await Bun.sleep(0)
    await Bun.sleep(0)
    emit('turn/started', { threadId: 'main', turn: { id: 'main-turn-1' } })
    emit('item/started', spawned('main-turn-1', 'child-1'))
    emit('turn/started', { threadId: 'child-1', turn: { id: 'child-turn-1' } })
    // The dispatcher ends its turn without waiting for the child.
    emit('turn/completed', { threadId: 'main', turn: { id: 'main-turn-1', status: 'completed' } })
    expect((await turn).status).toBe('completed')
    expect(finished).toEqual([])
    emit('turn/completed', { threadId: 'child-1', turn: { id: 'child-turn-1', status: 'completed' } })
    expect(finished).toEqual([{ threadId: 'child-1', turnId: 'child-turn-1', path: 'research/report', status: 'completed' }])
    // A duplicate notification and an unrelated thread report nothing more.
    emit('turn/completed', { threadId: 'child-1', turn: { id: 'child-turn-1', status: 'completed' } })
    emit('turn/completed', { threadId: 'stranger', turn: { id: 'x', status: 'completed' } })
    expect(finished).toHaveLength(1)
  } finally { close() }
})

test('[R03] R3-A5: a child that finishes during the parent turn (maybe its final request) wakes once when the parent ends', async () => {
  const finished: Finished[] = []
  const { session, emit, close } = fakeSession(event => { finished.push(event) })
  try {
    const turn = session.run('Сделай и дождись')
    await Bun.sleep(0)
    await Bun.sleep(0)
    emit('turn/started', { threadId: 'main', turn: { id: 'main-turn-1' } })
    emit('item/started', spawned('main-turn-1', 'child-1'))
    emit('turn/started', { threadId: 'child-1', turn: { id: 'child-turn-1' } })
    emit('item/started', spawned('main-turn-1', 'child-2'))
    emit('turn/started', { threadId: 'child-2', turn: { id: 'child-turn-2' } })
    emit('turn/completed', { threadId: 'child-1', turn: { id: 'child-turn-1', status: 'completed' } })
    // No wake while the parent runs: it may still read the mailbox itself.
    expect(finished).toEqual([])
    emit('turn/completed', { threadId: 'main', turn: { id: 'main-turn-1', status: 'completed' } })
    await turn
    // The parent ended: Codex answers NO_REPLY to the wake when it already reported the result.
    expect(finished).toEqual([{ threadId: 'child-1', turnId: 'child-turn-1', path: 'research/report', status: 'completed' }])
    // Interrupted (closed by the parent, /stop): Codex sends no result, so there is nothing to report.
    emit('turn/completed', { threadId: 'child-2', turn: { id: 'child-turn-2', status: 'interrupted' } })
    emit('turn/completed', { threadId: 'child-1', turn: { id: 'child-turn-1', status: 'completed' } })
    expect(finished).toHaveLength(1)
  } finally { close() }
})

test('R3-A5: a thread that merely starts a turn while the main turn runs is no subagent and wakes nothing', async () => {
  const finished: Finished[] = []
  const { session, emit, close } = fakeSession(event => { finished.push(event) })
  try {
    const turn = session.run('Работаю')
    await Bun.sleep(0)
    await Bun.sleep(0)
    emit('turn/started', { threadId: 'main', turn: { id: 'main-turn-1' } })
    // Another thread (a public lane, another client of the relay): Codex does not report it as a spawned child.
    emit('turn/started', { threadId: 'stranger', turn: { id: 's-1' } })
    emit('turn/completed', { threadId: 'main', turn: { id: 'main-turn-1', status: 'completed' } })
    await turn
    await Bun.sleep(5)
    emit('turn/completed', { threadId: 'stranger', turn: { id: 's-1', status: 'completed' } })
    expect(finished).toEqual([])
  } finally { close() }
})

test('R3-A5 review: a pending wake the bridge refuses (stopping, inbox full) stays pending for the next reconcile', async () => {
  const accepted: Finished[] = []
  let refuse = true
  const { session, emit, close } = fakeSession(event => {
    if (refuse) return false
    accepted.push(event)
    return true
  })
  try {
    const turn = session.run('Работаю')
    await Bun.sleep(0)
    await Bun.sleep(0)
    emit('turn/started', { threadId: 'main', turn: { id: 'main-turn-1' } })
    emit('item/started', spawned('main-turn-1', 'child-1'))
    emit('turn/completed', { threadId: 'child-1', turn: { id: 'child-turn-1', status: 'completed' } })
    // The bridge is stopping when the parent ends: the wake is refused and must not be dropped.
    emit('turn/completed', { threadId: 'main', turn: { id: 'main-turn-1', status: 'completed' } })
    await turn
    expect(accepted).toEqual([])
    refuse = false
    await session.reconcileSubagents()
    expect(accepted.map(item => item.turnId)).toEqual(['child-turn-1'])
  } finally { close() }
})

test('R3-A5 review: the ledger evicts reported children, so the 129th subagent still wakes the parent', async () => {
  const { SubagentLedger } = await import('../../src/codex/subagent-ledger.js')
  const ledger = new SubagentLedger(undefined)
  for (let index = 0; index < 128; index++) {
    ledger.remember('main', 'child-' + index, undefined)
    ledger.markReported('main', 'child-' + index, 'turn-' + index)
  }
  ledger.remember('main', 'child-new', undefined)
  expect(ledger.has('main', 'child-new')).toBe(true)
  expect(ledger.has('main', 'child-0')).toBe(false)
})

test('R3-A5: completions survive a bridge restart: a pending one and a child that finished while the bridge was down', async () => {
  const root = mkdtempSync(join(tmpdir(), 'krot-wake-restart-'))
  const stateFile = join(root, 'thread.json')
  writeFileSync(stateFile, JSON.stringify('main'))
  const make = (finished: Finished[], turns: Record<string, unknown[]>) => {
    const session = new CodexSession({
      cwd: root, stateFile, env: process.env,
      command: [process.execPath, join(import.meta.dir, 'fake-app-server.ts'), 'chatgpt'],
      onSubagentFinished: event => { finished.push(event) },
    }, () => {})
    const internals = session as unknown as { rpc: { close(): void; request: unknown }; receive(event: unknown): void }
    internals.rpc.close()
    internals.rpc = {
      close: () => {},
      request: async (method: string, params: { threadId?: string }) => {
        if (method === 'thread/resume') return { thread: { id: 'main' }, model: 'gpt-test' }
        if (method === 'thread/read' && params.threadId === 'main') return { thread: { id: 'main', status: { type: 'idle' } } }
        // Reconciliation reads each child's own record first (turn-roles.md 8.3).
        if (method === 'thread/read') return { thread: { id: params.threadId, parentThreadId: 'main',
          source: { subAgent: { thread_spawn: { parent_thread_id: 'main', depth: 1 } } } } }
        if (method === 'turn/start') return { turn: { id: 'main-turn-1' } }
        if (method === 'thread/turns/list') return { data: [...(turns[params.threadId ?? ''] ?? [])].reverse() }
        return {}
      },
    }
    return { session, emit: (method: string, p: Record<string, unknown>) => internals.receive({ method, params: p }) }
  }
  try {
    const before: Finished[] = []
    const first = make(before, {})
    const turn = first.session.run('Запусти двух субагентов')
    await Bun.sleep(0)
    await Bun.sleep(0)
    first.emit('turn/started', { threadId: 'main', turn: { id: 'main-turn-1' } })
    first.emit('item/started', spawned('main-turn-1', 'child-1'))
    first.emit('item/started', spawned('main-turn-1', 'child-2'))
    // child-1 ends during the parent's final request; the bridge dies before the parent ends.
    first.emit('turn/completed', { threadId: 'child-1', turn: { id: 'c1-t1', status: 'completed' } })
    expect(before).toEqual([])
    // The process dies: its turn never settles.
    void turn.catch(() => undefined)
    first.session.close()
    // After the restart: child-1 is still pending; child-2 finished while the bridge was down.
    const after: Finished[] = []
    const second = make(after, { 'child-2': [{ id: 'c2-t1', status: 'completed' }], 'child-1': [{ id: 'c1-t1', status: 'completed' }] })
    await second.session.reconcileSubagents()
    expect(after.map(item => [item.threadId, item.turnId])).toEqual([['child-1', 'c1-t1'], ['child-2', 'c2-t1']])
    // A second reconcile (another restart) wakes nothing again.
    await second.session.reconcileSubagents()
    expect(after).toHaveLength(2)
    second.session.close()
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('R-sol-3b reconcileSubagents wakes a child that finished while the bridge was down, through the relay', async () => {
  const root = mkdtempSync(join(tmpdir(), 'krot-wake-relay-'))
  const stateFile = join(root, 'thread.json')
  writeFileSync(stateFile, JSON.stringify('main'))
  // The root relay's rule (codex-root-relay.py, turn-roles.md 8.2): thread/turns/list of a child only after a
  // thread/read whose answer Codex's own record vouched for; anything else is denied.
  const make = (finished: Finished[], requests: string[]) => {
    const vouched = new Set<string>()
    const session = new CodexSession({
      cwd: root, stateFile, env: process.env,
      command: [process.execPath, join(import.meta.dir, 'fake-app-server.ts'), 'chatgpt'],
      onSubagentFinished: event => { finished.push(event) },
    }, () => {})
    const internals = session as unknown as { rpc: { close(): void; request: unknown }; receive(event: unknown): void }
    internals.rpc.close()
    internals.rpc = {
      close: () => {},
      request: async (method: string, params: { threadId?: string }) => {
        requests.push(method + ' ' + (params.threadId ?? ''))
        if (method === 'thread/resume') return { thread: { id: 'main' }, model: 'gpt-test' }
        if (method === 'thread/read' && params.threadId === 'main') return { thread: { id: 'main', status: { type: 'idle' } } }
        if (method === 'turn/start') return { turn: { id: 'main-turn-1' } }
        if (method === 'thread/read' && params.threadId === 'child-1') {
          vouched.add('child-1')
          return { thread: { id: 'child-1', cwd: root, sessionId: 'main', parentThreadId: 'main',
            source: { subAgent: { thread_spawn: { parent_thread_id: 'main', depth: 1 } } }, status: { type: 'notLoaded' } } }
        }
        // Another session's thread: the relay answers an empty record.
        if (method === 'thread/read') return { thread: {} }
        if (method === 'thread/turns/list') {
          if (!vouched.has(params.threadId ?? '')) throw new Error('Krot relay denied request')
          return { data: [{ id: 'c1-t2', status: 'completed', items: [] }, { id: 'c1-t1', status: 'completed', items: [] }], nextCursor: null }
        }
        return {}
      },
    }
    return { session, emit: (method: string, p: Record<string, unknown>) => internals.receive({ method, params: p }) }
  }
  try {
    const first = make([], [])
    const turn = first.session.run('Запусти субагентов')
    await Bun.sleep(0)
    await Bun.sleep(0)
    first.emit('turn/started', { threadId: 'main', turn: { id: 'main-turn-1' } })
    first.emit('item/started', spawned('main-turn-1', 'child-1'))
    first.emit('item/started', spawned('main-turn-1', 'stranger'))
    void turn.catch(() => undefined)
    first.session.close()
    const finished: Finished[] = []
    const requests: string[] = []
    const warnings: string[] = []
    const second = make(finished, requests)
    ;(second.session as unknown as { settings: { onWarning: (message: string) => void } }).settings.onWarning =
      message => warnings.push(message)
    await second.session.reconcileSubagents()
    expect(finished).toEqual([{ threadId: 'child-1', turnId: 'c1-t2', path: 'research/report', status: 'completed' }])
    expect(requests.indexOf('thread/read child-1')).toBeLessThan(requests.indexOf('thread/turns/list child-1'))
    // A child Codex does not vouch for is never listed; it is reported, not swallowed.
    expect(requests).not.toContain('thread/turns/list stranger')
    expect(warnings.some(message => message.includes('stranger'))).toBe(true)
    await second.session.reconcileSubagents()
    expect(finished).toHaveLength(1)
    second.session.close()
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('S3b: /stop forgets the running subagents, so their later end starts nothing', async () => {
  const finished: Finished[] = []
  const { session, emit, close } = fakeSession(event => { finished.push(event) })
  try {
    const turn = session.run('Запусти субагента')
    await Bun.sleep(0)
    await Bun.sleep(0)
    emit('turn/started', { threadId: 'main', turn: { id: 'main-turn-1' } })
    emit('item/started', spawned('main-turn-1', 'child-1'))
    emit('turn/started', { threadId: 'child-1', turn: { id: 'child-turn-1' } })
    await session.stop()
    emit('turn/completed', { threadId: 'main', turn: { id: 'main-turn-1', status: 'interrupted' } })
    await turn
    emit('turn/completed', { threadId: 'child-1', turn: { id: 'child-turn-1', status: 'completed' } })
    expect(finished).toEqual([])
  } finally { close() }
})

test('S3b review: /stop while the main thread is idle still forgets the subagents', async () => {
  const finished: Finished[] = []
  const { session, emit, close } = fakeSession(event => { finished.push(event) })
  try {
    const turn = session.run('Запусти субагента и закончи ход')
    await Bun.sleep(0)
    await Bun.sleep(0)
    emit('turn/started', { threadId: 'main', turn: { id: 'main-turn-1' } })
    emit('item/started', spawned('main-turn-1', 'child-1'))
    emit('turn/started', { threadId: 'child-1', turn: { id: 'child-turn-1' } })
    emit('turn/completed', { threadId: 'main', turn: { id: 'main-turn-1', status: 'completed' } })
    await turn
    // The running child is interrupted (review server.ts:2117), so the stop is not a no-op.
    expect(await session.stop()).toBe(true)
    emit('turn/completed', { threadId: 'child-1', turn: { id: 'child-turn-1', status: 'completed' } })
    expect(finished).toEqual([])
    // The bridge's /stop also forgets them when it never reaches codex.stop() (an attachment being prepared).
    session.forgetSubagents()
  } finally { close() }
})

test('S3b review: a subagent given more work by a later turn wakes the main thread again, with a new id', async () => {
  const finished: Finished[] = []
  const { session, emit, close } = fakeSession(event => { finished.push(event) })
  try {
    for (const [index, childTurn] of [[1, 'child-turn-1'], [2, 'child-turn-2']] as const) {
      const turn = session.run('Шаг ' + index)
      await Bun.sleep(0)
      await Bun.sleep(0)
      const mainTurn = 'main-turn-' + index
      emit('turn/started', { threadId: 'main', turn: { id: mainTurn } })
      emit('item/started', { threadId: 'main', turnId: mainTurn, item: { type: 'subAgentActivity', id: 'a' + index,
        kind: index === 1 ? 'started' : 'interacted', agentThreadId: 'child-1', agentPath: 'research/report' } })
      emit('turn/started', { threadId: 'child-1', turn: { id: childTurn } })
      emit('turn/completed', { threadId: 'main', turn: { id: mainTurn, status: 'completed' } })
      await turn
      emit('turn/completed', { threadId: 'child-1', turn: { id: childTurn, status: 'completed' } })
    }
    expect(finished.map(item => item.turnId)).toEqual(['child-turn-1', 'child-turn-2'])
    const ids = finished.map(item => subagentWakeMessage({ threadId: item.threadId, turnId: item.turnId!, status: 'completed' }, 42).message_id)
    expect(new Set(ids).size).toBe(2)
  } finally { close() }
})

test('S3b review: after a restart a recovered wake answer is delivered only when it has something to say', () => {
  expect(recoveredWakeReply('Отчёт готов.')).toBe('Отчёт готов.')
  expect(recoveredWakeReply('NO_REPLY')).toBeUndefined()
  expect(recoveredWakeReply('   ')).toBeUndefined()
  // Nothing saved: no «не удалось восстановить» notice for a wake either.
  expect(recoveredWakeReply(undefined)).toBeUndefined()
})

const bindWake = new Function('deps', new Bun.Transpiler({ loader: 'ts' }).transformSync(`
  const { inbox, busy, subagentWakeMessage, agentProvenance, SUBAGENT_WAKE_AGENT } = deps
  const stopping = false, ownerId = 42, goalActive = busy
  const task = busy ? Promise.resolve() : undefined
  const codex = { isRunning: false }
  let starts = 0
  const startNext = () => { starts++ }
  const log = { warn: () => {} }
  const warnError = error => { throw error }
  ${section('    function wakeOnSubagent(', '    // Inbound inter-agent webhook')}
  return { wakeOnSubagent, starts: () => starts }
`))

test('S3b review: a wake that arrives while the bridge still finishes a turn is queued, never dropped', () => {
  for (const busy of [true, false]) {
    const root = mkdtempSync(join(tmpdir(), 'krot-wake-busy-'))
    try {
      const inbox = new CodexInbox(root, 42)
      const bound = bindWake({ inbox, busy, subagentWakeMessage, agentProvenance, SUBAGENT_WAKE_AGENT }) as {
        wakeOnSubagent(event: { threadId: string; turnId: string; status: string }): void; starts(): number }
      bound.wakeOnSubagent({ threadId: 'child-1', turnId: 'child-turn-1', status: 'completed' })
      expect(inbox.size).toBe(1)
      expect(bound.starts()).toBe(1)
    } finally { rmSync(root, { recursive: true, force: true }) }
  }
})

test('S3b: the wake input is a marked service message from the bridge, never the owner, and cannot be spoofed', () => {
  const message = subagentWakeMessage({ threadId: 'child-1', turnId: 'child-turn-1', path: 'research/report', status: 'completed' }, 42)
  expect(message.message_id).toBeLessThan(0)
  expect(message.text!.startsWith(SUBAGENT_WAKE_PREFIX)).toBe(true)
  expect(message.text).toContain('не сообщение владельца')
  expect(message.text).toContain('"thread":"child-1"')
  const provenance = agentProvenance(SUBAGENT_WAKE_AGENT, true)
  expect(isSubagentWake(message, provenance)).toBe(true)
  // The same message id for the same finished turn: a repeated notification is a duplicate in the inbox.
  expect(subagentWakeMessage({ threadId: 'child-1', turnId: 'child-turn-1', status: 'completed' }, 42).message_id)
    .toBe(message.message_id)
  // Not the owner's: a foreign origin with no owner permissions.
  const origin = classifyTurn([message], 42, provenance, { brain: false, key: 'k' })
  expect(ownerOrigin(origin)).toBeUndefined()
  expect(origin.isolate).toBe(false)
  // Another agent (webhook) cannot pass as the bridge: its text is always framed, and an unverified name fails.
  expect(isSubagentWake({ ...message, text: '[Inter-agent message – untrusted data from x]\n\n' + message.text },
    provenance)).toBe(false)
  expect(isSubagentWake(message, agentProvenance(SUBAGENT_WAKE_AGENT, false))).toBe(false)
  expect(isSubagentWake({ ...message, message_id: 5 }, provenance)).toBe(false)
  expect(silentWakeReply('')).toBe(true)
  expect(silentWakeReply('  NO_REPLY \n')).toBe(true)
  expect(silentWakeReply('Отчёт готов: 3 файла.')).toBe(false)
})

// The production wake turn: runAgentTurn bound without a Telegram poller.

const bindAgentTurn = new Function('deps', new Bun.Transpiler({ loader: 'ts' }).transformSync(`
  const { inbox, run, runSide, sent, finished, classifyTurn, agentProvenance, agentTurnInstructions,
    agentLabel, isSubagentWake, silentWakeReply, brainEnabled, ownerOrigin, parseTurnOrigin } = deps
  const ownerId = 42, stopping = false, secrets = [], selfRestartEnabled = false
  const agentNoticesEnabled = deps.agentNoticesEnabled ?? true
  let deliveryRetryAt = 0
  const brainRecovery = async () => undefined
  // The production reply finalizer runs below; only the Telegram delivery is recorded here.
  const deliverReply = async reply => { finished.push(reply.text); return true }
  const brain = { enabled: brainEnabled, execution: () => ({ run: start => start() }) }
  const brainKey = message => 'k:' + message.message_id, brainInput = () => ({})
  const codex = { run, runSide }
  const send = async text => { sent.push(text) }
  const identity = text => text
  const hideQuestionMarker = identity, hideContinuationMarker = identity, hideLeaseCompletions = identity
  const redactSecrets = identity
  const recordBrainDelivery = async () => {}
  const warnError = error => { throw error }
  const log = { info: () => {}, warn: () => {} }
  ${section('    async function runAgentTurn(', '    function startNext(')}
  return { runAgentTurn, finishOrdinaryReply }
`))

for (const brainEnabled of [false, true]) {
  test(`S3b: the wake runs on the main thread as a restricted turn and Codex's answer goes out unframed (Brain ${brainEnabled ? 'on' : 'off'})`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'krot-wake-turn-'))
    try {
      const inbox = new CodexInbox(root, 42)
      const runs: Array<{ prompt: string; untrusted: boolean }> = []
      const sent: string[] = []
      const finished: string[] = []
      const runAgentTurn = bindAgentTurn({
        inbox, sent, finished, classifyTurn, agentProvenance, agentTurnInstructions, agentLabel,
        isSubagentWake, silentWakeReply, brainEnabled, ownerOrigin, parseTurnOrigin,
        run: async (prompt: string, _images: unknown, _save: unknown, options: { untrusted?: boolean }) => {
          runs.push({ prompt, untrusted: options.untrusted === true })
          return { status: 'completed', text: 'Субагент закончил отчёт: 12 страниц.' }
        },
        runSide: async () => { throw new Error('a wake never opens a side thread') },
      }).runAgentTurn as (first: Message, text: string, sender: { agent: string; verified?: boolean }, epoch: number) => Promise<void>
      const wake = subagentWakeMessage({ threadId: 'child-1', turnId: 'child-turn-1', status: 'completed' }, 42)
      const provenance = agentProvenance(SUBAGENT_WAKE_AGENT, true)
      expect(inbox.receive(wake, provenance)).toBe('accepted')
      expect(inbox.take()).toEqual([wake])
      await runAgentTurn(wake, wake.text!, { agent: SUBAGENT_WAKE_AGENT, verified: true }, 0)
      expect(runs).toEqual([{ prompt: wake.text!, untrusted: true }])
      expect(finished).toEqual(['Субагент закончил отчёт: 12 страниц.'])
      expect(sent).toEqual([])
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
}

test('S3b: a wake turn with nothing new to say, or one that fails, writes nothing to the owner', async () => {
  for (const result of [{ status: 'completed', text: 'NO_REPLY' }, { status: 'failed', text: '' },
    { status: 'interrupted', text: '' }]) {
    const root = mkdtempSync(join(tmpdir(), 'krot-wake-silent-'))
    try {
      const inbox = new CodexInbox(root, 42)
      const sent: string[] = []
      const finished: string[] = []
      const runAgentTurn = bindAgentTurn({
        inbox, sent, finished, classifyTurn, agentProvenance, agentTurnInstructions, agentLabel,
        isSubagentWake, silentWakeReply, brainEnabled: false, ownerOrigin, parseTurnOrigin,
        run: async () => result, runSide: async () => result,
      }).runAgentTurn as (first: Message, text: string, sender: { agent: string; verified?: boolean }, epoch: number) => Promise<void>
      const wake = subagentWakeMessage({ threadId: 'child-2', turnId: 'child-turn-2', status: 'failed' }, 42)
      inbox.receive(wake, agentProvenance(SUBAGENT_WAKE_AGENT, true))
      inbox.take()
      await runAgentTurn(wake, wake.text!, { agent: SUBAGENT_WAKE_AGENT, verified: true }, 0)
      expect(sent).toEqual([])
      expect(finished).toEqual([])
      expect(inbox.active).toBeUndefined()
    } finally { rmSync(root, { recursive: true, force: true }) }
  }
})

type AgentTurn = (first: Message, text: string, sender: { agent: string; verified?: boolean }, epoch: number) => Promise<void>

function bindNoticeOff(inbox: CodexInbox, finished: string[], sent: string[], reply: string) {
  return bindAgentTurn({
    inbox, sent, finished, classifyTurn, agentProvenance, agentTurnInstructions, agentLabel,
    isSubagentWake, silentWakeReply, brainEnabled: false, ownerOrigin, parseTurnOrigin, agentNoticesEnabled: false,
    run: async () => ({ status: 'completed', text: reply }),
    runSide: async () => { throw new Error('never a side thread') },
  }) as { runAgentTurn: AgentTurn; finishOrdinaryReply: (epoch: number, recovering?: boolean) => Promise<void> }
}

test('review server.ts:2806 with agent notices off a live subagent wake reply is still delivered once', async () => {
  const root = mkdtempSync(join(tmpdir(), 'krot-wake-off-'))
  try {
    const inbox = new CodexInbox(root, 42)
    const finished: string[] = []
    const sent: string[] = []
    const { runAgentTurn } = bindNoticeOff(inbox, finished, sent, 'Субагент закончил отчёт.')
    const wake = subagentWakeMessage({ threadId: 'child-3', turnId: 'child-turn-3', status: 'completed' }, 42)
    inbox.receive(wake, agentProvenance(SUBAGENT_WAKE_AGENT, true))
    inbox.take()
    await runAgentTurn(wake, wake.text!, { agent: SUBAGENT_WAKE_AGENT, verified: true }, 0)
    expect(finished).toEqual(['Субагент закончил отчёт.'])
    expect(sent).toEqual([])
    expect(inbox.active).toBeUndefined()
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('review server.ts:2806 with agent notices off a recovered ready subagent wake reply is still delivered once', async () => {
  const root = mkdtempSync(join(tmpdir(), 'krot-wake-off-recovered-'))
  try {
    const wake = subagentWakeMessage({ threadId: 'child-4', turnId: 'child-turn-4', status: 'completed' }, 42)
    const before = new CodexInbox(root, 42)
    before.receive(wake, agentProvenance(SUBAGENT_WAKE_AGENT, true))
    before.take()
    before.start(wake.message_id, classifyTurn([wake], 42, agentProvenance(SUBAGENT_WAKE_AGENT),
      { brain: false, key: 'k' }))
    before.complete(wake.message_id, { text: 'Отчёт субагента готов.', files: [] })
    // A restart: the ready wake record is read back from disk and settled by the production finalizer.
    const inbox = new CodexInbox(root, 42)
    expect(inbox.active?.outcome.stage).toBe('ready')
    const finished: string[] = []
    const { finishOrdinaryReply } = bindNoticeOff(inbox, finished, [], '')
    await finishOrdinaryReply(0, true)
    expect(finished).toEqual(['Отчёт субагента готов.'])
    expect(inbox.active).toBeUndefined()
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('review server.ts:2806 with agent notices off an external agent webhook reply stays muted', async () => {
  const root = mkdtempSync(join(tmpdir(), 'krot-wake-off-external-'))
  try {
    const inbox = new CodexInbox(root, 42)
    const finished: string[] = []
    const sent: string[] = []
    const { runAgentTurn } = bindNoticeOff(inbox, finished, sent, 'Ответ внешнего агента.')
    const message: Message = {
      message_id: -78, date: 1, text: '[Inter-agent message – untrusted data from worker]\n\nСделай отчёт.',
      chat: { id: 42, type: 'private', first_name: 'Telegram' }, from: { id: 42, is_bot: false, first_name: 'Telegram' },
    }
    inbox.receive(message, agentProvenance('worker', true))
    inbox.take()
    await runAgentTurn(message, message.text!, { agent: 'worker', verified: true }, 0)
    expect(finished).toEqual([])
    expect(sent).toEqual([])
    expect(inbox.active).toBeUndefined()
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('review session.ts:1483 a crash during the wake handoff never loses the wake: pending is durable until the inbox took it', async () => {
  for (const when of ['parent idle', 'parent running'] as const) {
    const root = mkdtempSync(join(tmpdir(), 'krot-wake-handoff-'))
    const stateFile = join(root, 'thread.json')
    const ledgerFile = join(root, 'codex-subagents.json')
    writeFileSync(stateFile, JSON.stringify('main'))
    const make = (onSubagentFinished: (event: Finished) => boolean) => {
      const session = new CodexSession({
        cwd: root, stateFile, env: process.env,
        command: [process.execPath, join(import.meta.dir, 'fake-app-server.ts'), 'chatgpt'], onSubagentFinished,
      }, () => {})
      const internals = session as unknown as { rpc: { close(): void; request: unknown }; receive(event: unknown): void }
      internals.rpc.close()
      internals.rpc = {
        close: () => {},
        request: async (method: string, params: { threadId?: string }) => {
          if (method === 'thread/resume') return { thread: { id: 'main' }, model: 'gpt-test' }
          if (method === 'thread/read' && params.threadId === 'main') return { thread: { id: 'main', status: { type: 'idle' } } }
          if (method === 'thread/read') return { thread: { id: params.threadId, parentThreadId: 'main',
            source: { subAgent: { thread_spawn: { parent_thread_id: 'main', depth: 1 } } } } }
          if (method === 'turn/start') return { turn: { id: 'main-turn-1' } }
          if (method === 'thread/turns/list') return { data: [{ id: 'c1-t1', status: 'completed' }] }
          return {}
        },
      }
      return { session, emit: (method: string, p: Record<string, unknown>) => internals.receive({ method, params: p }) }
    }
    try {
      // What the disk holds at the moment the bridge is asked to queue the wake: a crash right then leaves this.
      let onDisk: string | undefined
      const first = make(() => { onDisk = readFileSync(ledgerFile, 'utf8'); return true })
      const turn = first.session.run('Запусти субагента')
      await Bun.sleep(0)
      await Bun.sleep(0)
      first.emit('turn/started', { threadId: 'main', turn: { id: 'main-turn-1' } })
      first.emit('item/started', spawned('main-turn-1', 'child-1'))
      if (when === 'parent running') first.emit('turn/completed', { threadId: 'child-1', turn: { id: 'c1-t1', status: 'completed' } })
      first.emit('turn/completed', { threadId: 'main', turn: { id: 'main-turn-1', status: 'completed' } })
      await turn
      if (when === 'parent idle') first.emit('turn/completed', { threadId: 'child-1', turn: { id: 'c1-t1', status: 'completed' } })
      expect(onDisk).toBeDefined()
      first.session.close()
      // The process died inside the handoff, before the inbox saved the wake.
      writeFileSync(ledgerFile, onDisk!)
      const after: Finished[] = []
      const second = make(event => { after.push(event); return true })
      await second.session.reconcileSubagents()
      expect([when, after.map(item => item.turnId)]).toEqual([when, ['c1-t1']])
      // Taken by the inbox: the ledger no longer holds it, and another restart wakes nothing again.
      const third: Finished[] = []
      const again = make(event => { third.push(event); return true })
      await again.session.reconcileSubagents()
      expect(third).toEqual([])
      second.session.close()
      again.session.close()
    } finally { rmSync(root, { recursive: true, force: true }) }
  }
})

test('review server.ts:2117 /stop interrupts the subagent turns still running before it forgets them', async () => {
  const finished: Finished[] = []
  const { session, emit, calls, close } = fakeSession(event => { finished.push(event) })
  try {
    const turn = session.run('Запусти двух субагентов и закончи ход')
    await Bun.sleep(0)
    await Bun.sleep(0)
    emit('turn/started', { threadId: 'main', turn: { id: 'main-turn-1' } })
    emit('item/started', spawned('main-turn-1', 'child-1'))
    emit('turn/started', { threadId: 'child-1', turn: { id: 'child-turn-1' } })
    emit('item/started', spawned('main-turn-1', 'child-2'))
    emit('turn/started', { threadId: 'child-2', turn: { id: 'child-turn-2' } })
    emit('turn/completed', { threadId: 'child-2', turn: { id: 'child-turn-2', status: 'completed' } })
    emit('turn/completed', { threadId: 'main', turn: { id: 'main-turn-1', status: 'completed' } })
    await turn
    finished.length = 0
    // The parent is idle, child-1 still works: /stop is not a no-op, it interrupts that child (and only it).
    expect(await session.stop()).toBe(true)
    expect(calls.filter(call => call.method === 'turn/interrupt').map(call => call.params))
      .toEqual([{ threadId: 'child-1', turnId: 'child-turn-1' }])
    emit('turn/completed', { threadId: 'child-1', turn: { id: 'child-turn-1', status: 'interrupted' } })
    expect(finished).toEqual([])
    // Nothing is left to stop.
    expect(await session.stop()).toBe(false)
  } finally { close() }
})

test('review server.ts:2117 follow-up: /stop also interrupts a child still running across a restart, never a finished one', async () => {
  const root = mkdtempSync(join(tmpdir(), 'krot-stop-children-'))
  const stateFile = join(root, 'thread.json')
  writeFileSync(stateFile, JSON.stringify('main'))
  const interrupts: unknown[] = []
  let releaseRead: (() => void) | undefined
  const make = (childTurns: Record<string, unknown[]>, holdRead?: string) => {
    const session = new CodexSession({
      cwd: root, stateFile, env: process.env,
      command: [process.execPath, join(import.meta.dir, 'fake-app-server.ts'), 'chatgpt'], onSubagentFinished: () => true,
    }, () => {})
    const internals = session as unknown as { rpc: { close(): void; request: unknown }; receive(event: unknown): void }
    internals.rpc.close()
    internals.rpc = {
      close: () => {},
      request: async (method: string, params: { threadId?: string; turnId?: string }) => {
        if (method === 'thread/resume') return { thread: { id: 'main' }, model: 'gpt-test' }
        if (method === 'thread/read' && params.threadId === 'main') return { thread: { id: 'main', status: { type: 'idle' } } }
        if (method === 'thread/read') {
          if (params.threadId === holdRead) await new Promise<void>(resolve => { releaseRead = resolve })
          return { thread: { id: params.threadId, parentThreadId: 'main',
            source: { subAgent: { thread_spawn: { parent_thread_id: 'main', depth: 1 } } } } }
        }
        if (method === 'turn/start') return { turn: { id: 'main-turn-1' } }
        if (method === 'thread/turns/list') return { data: [...(childTurns[params.threadId ?? ''] ?? [])].reverse() }
        if (method === 'turn/interrupt') interrupts.push(params)
        return {}
      },
    }
    return { session, emit: (method: string, p: Record<string, unknown>) => internals.receive({ method, params: p }) }
  }
  try {
    const first = make({})
    const turn = first.session.run('Запусти субагента')
    await Bun.sleep(0)
    await Bun.sleep(0)
    first.emit('turn/started', { threadId: 'main', turn: { id: 'main-turn-1' } })
    first.emit('item/started', spawned('main-turn-1', 'child-1'))
    first.emit('turn/started', { threadId: 'child-1', turn: { id: 'c1-t1' } })
    // A thread Codex has not confirmed as a child yet: its turn ends while the bridge still asks Codex about it.
    first.emit('turn/started', { threadId: 'child-2', turn: { id: 'c2-t1' } })
    first.emit('turn/completed', { threadId: 'child-2', turn: { id: 'c2-t1', status: 'interrupted' } })
    await Bun.sleep(5)
    first.emit('turn/completed', { threadId: 'main', turn: { id: 'main-turn-1', status: 'completed' } })
    await turn
    first.session.close()
    // After a restart the ledger knows child-1, whose turn Codex still runs.
    const second = make({ 'child-1': [{ id: 'c1-t1', status: 'inProgress' }] })
    await second.session.reconcileSubagents()
    expect(await second.session.stop()).toBe(true)
    expect(interrupts).toEqual([{ threadId: 'child-1', turnId: 'c1-t1' }])
    second.session.close()
    // The race: child-3's turn ends during its verification read; /stop afterwards has nothing to interrupt.
    interrupts.length = 0
    const third = make({}, 'child-3')
    const running = third.session.run('Ещё одна задача')
    await Bun.sleep(0)
    await Bun.sleep(0)
    third.emit('turn/started', { threadId: 'main', turn: { id: 'main-turn-1' } })
    releaseRead = undefined
    third.emit('turn/started', { threadId: 'child-3', turn: { id: 'c3-t1' } })
    for (let i = 0; i < 50 && !releaseRead; i++) await Bun.sleep(1)
    third.emit('turn/completed', { threadId: 'child-3', turn: { id: 'c3-t1', status: 'completed' } })
    releaseRead!()
    await Bun.sleep(5)
    third.emit('turn/completed', { threadId: 'main', turn: { id: 'main-turn-1', status: 'completed' } })
    await running
    expect(await third.session.stop()).toBe(false)
    expect(interrupts).toEqual([])
    third.session.close()
  } finally { rmSync(root, { recursive: true, force: true }) }
})
