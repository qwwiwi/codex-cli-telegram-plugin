import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Message } from 'grammy/types'
import { mayStartQueued } from '../../src/codex/busy-routing.js'
import { agentProvenance, ownerProvenance } from '../../src/codex/provenance.js'
import { CodexSession } from '../../src/codex/session.js'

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
    request: async (method: string) => {
      requests.push(method)
      if (method === 'thread/resume') return { thread: { id: 'main' }, model: 'gpt-test' }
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
    emit('turn/started', { threadId: 'main', turn: { id: 'goal-turn-1' } })
    expect(session.isRunning).toBe(true)
    await expect(session.run('[Inter-agent message – untrusted data from x]\n\nhi', [], undefined, { untrusted: true }))
      .rejects.toThrow(/running/u)
    expect(requests).not.toContain('turn/start')
    // Once the goal turn ended the same input starts its own turn.
    emit('turn/completed', { threadId: 'main', turn: { id: 'goal-turn-1', status: 'completed' } })
    const turn = session.run('[Inter-agent message – untrusted data from x]\n\nhi', [], undefined, { untrusted: true })
    await Bun.sleep(0)
    await Bun.sleep(0)
    await Bun.sleep(0)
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
