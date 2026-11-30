import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Message } from 'grammy/types'
import { mayStartQueued } from '../../src/codex/busy-routing.js'
import { agentProvenance, ownerProvenance } from '../../src/codex/provenance.js'
import { CodexSession, TurnRefusedError } from '../../src/codex/session.js'
import { CodexInbox } from '../../src/codex/inbox.js'
import { classifyTurn, ownerOrigin } from '../../src/codex/turn-origin.js'

// Codex 0.172.0 answers turn/start on a thread whose turn is still running by steering the input into that turn
// and returning the running turn's id (app-server turn_processor.rs:722-763, core session/turn_input.rs:457-527).
// Untrusted input (another agent, a forward, the subagent wake) would land inside the owner's turn with the
// owner's permissions, so it must never be sent as turn/start while a main-thread turn may be running.

function scriptedSession() {
  const root = mkdtempSync(join(tmpdir(), 'krot-untrusted-busy-'))
  const stateFile = join(root, 'thread.json')
  writeFileSync(stateFile, JSON.stringify('main'))
  const session = new CodexSession({
    cwd: root, stateFile, env: process.env,
    command: [process.execPath, join(import.meta.dir, 'fake-app-server.ts'), 'chatgpt'],
    // The owner's /goal runs on the main thread: Codex starts its turns itself.
    mayRunGoal: () => true,
  }, () => {})
  const requests: string[] = []
  const internals = session as unknown as { rpc: { close(): void; request: unknown }; receive(event: unknown): void }
  internals.rpc.close()
  internals.rpc = {
    close: () => {},
    request: async (method: string, params: { threadId?: string }) => {
      requests.push(method)
      if (method === 'thread/resume') return { thread: { id: 'main' }, model: 'gpt-test' }
      // The turn gate reads the main thread before every start (turn-roles.md T07).
      if (method === 'thread/read' && params.threadId === 'main') return { thread: { id: 'main', status: { type: 'idle' } } }
      if (method === 'turn/start') return { turn: { id: 'started-' + requests.length } }
      return {}
    },
  }
  const emit = (method: string, params: Record<string, unknown>) => internals.receive({ method, params })
  return { session, emit, requests, close: () => { session.close(); rmSync(root, { recursive: true, force: true }) } }
}

test('untrusted input never sends turn/start while a goal turn runs on the main thread', async () => {
  const { session, emit, requests, close } = scriptedSession()
  try {
    // The turn gate exists once the main thread is open (turn-roles.md T40).
    await session.attachGoalThread()
    emit('turn/started', { threadId: 'main', turn: { id: 'goal-turn-1' } })
    expect(session.isRunning).toBe(true)
    await expect(session.run('[Inter-agent message – untrusted data from x]\n\nhi', [], undefined, { untrusted: true }))
      .rejects.toBeInstanceOf(TurnRefusedError)
    expect(requests).not.toContain('turn/start')
    // Once the goal turn ended (and the gate restored the owner mode) the same input starts its own turn.
    emit('turn/completed', { threadId: 'main', turn: { id: 'goal-turn-1', status: 'completed' } })
    for (let i = 0; i < 50 && session.isRunning; i++) await Bun.sleep(1)
    const turn = session.run('[Inter-agent message – untrusted data from x]\n\nhi', [], undefined, { untrusted: true })
    for (let i = 0; i < 50 && !requests.includes('turn/start'); i++) await Bun.sleep(1)
    expect(requests).toContain('turn/start')
    const started = requests.length
    emit('turn/completed', { threadId: 'main', turn: { id: 'started-' + started, status: 'completed' } })
    expect((await turn).status).toBe('completed')
  } finally { close() }
})

const message = (id: number, extra: Partial<Message> = {}): Message => ({
  message_id: id, date: 1, text: 'x', chat: { id: 42, type: 'private', first_name: 'O' },
  from: { id: 42, is_bot: false, first_name: 'O' }, ...extra,
} as Message)

test('the queue holds untrusted input while the owner goal or any main turn may run; owner words go on', () => {
  const forward = message(2, { forward_origin: { type: 'hidden_user', date: 1, sender_user_name: 'Someone' } })
  const agent = message(-5)
  for (const busy of [{ goalActive: true, running: false }, { goalActive: false, running: true }]) {
    expect(mayStartQueued([agent], agentProvenance('worker', true), busy)).toBe(false)
    expect(mayStartQueued([forward], ownerProvenance, busy)).toBe(false)
    expect(mayStartQueued([message(3), forward], ownerProvenance, busy)).toBe(false)
    expect(mayStartQueued([message(3)], ownerProvenance, busy)).toBe(true)
  }
  const idle = { goalActive: false, running: false }
  expect(mayStartQueued([agent], agentProvenance('worker', true), idle)).toBe(true)
  expect(mayStartQueued([forward], ownerProvenance, idle)).toBe(true)
})

test('R3-B: with Brain on, an owner message carrying foreign text waits while the goal or a main turn runs', () => {
  const quoted = message(4, { text: 'Глянь это', entities: [{ type: 'blockquote', offset: 0, length: 4 }] })
  const forwardedCaption = message(5, { text: 'Глянь это', entities: [{ type: 'expandable_blockquote', offset: 0, length: 4 }] })
  for (const item of [quoted, forwardedCaption]) {
    const origin = classifyTurn([item], 42, ownerProvenance, { brain: true, key: 'k', replyBotId: 7 })
    expect(ownerOrigin(origin)).toBeUndefined()
    const foreignOrigin = !ownerOrigin(origin)
    expect(mayStartQueued([item], ownerProvenance, { goalActive: true, running: false, foreignOrigin })).toBe(false)
    expect(mayStartQueued([item], ownerProvenance, { goalActive: false, running: true, foreignOrigin })).toBe(false)
    expect(mayStartQueued([item], ownerProvenance, { goalActive: false, running: false, foreignOrigin })).toBe(true)
  }
})

test('R3-B: a turn refused because the main thread is busy goes back to the queue head, not left running', async () => {
  const { session, emit, close } = scriptedSession()
  const root = mkdtempSync(join(tmpdir(), 'krot-requeue-'))
  try {
    await session.attachGoalThread()
    emit('turn/started', { threadId: 'main', turn: { id: 'goal-turn-1' } })
    await expect(session.run('x', [], undefined, { untrusted: true })).rejects.toBeInstanceOf(TurnRefusedError)
    const inbox = new CodexInbox(root, 42)
    expect(inbox.receive(message(8), ownerProvenance)).toBe('accepted')
    expect(inbox.receive(message(9), ownerProvenance)).toBe('accepted')
    const group = inbox.take()!
    inbox.start(8, classifyTurn(group, 42, ownerProvenance, { brain: true, key: 'k' }))
    expect(inbox.requeueUnstarted(8)).toBe(true)
    expect(inbox.active).toBeUndefined()
    expect(inbox.take()!.map(item => item.message_id)).toEqual([8])
    // A record whose turn Codex accepted is never requeued: it would run twice.
    inbox.start(8, classifyTurn(group, 42, ownerProvenance, { brain: true, key: 'k' }))
    inbox.assignTurn(8, 'turn-1')
    expect(inbox.requeueUnstarted(8)).toBe(false)
    expect(inbox.active?.messages[0]?.message_id).toBe(8)
  } finally { close(); rmSync(root, { recursive: true, force: true }) }
})
