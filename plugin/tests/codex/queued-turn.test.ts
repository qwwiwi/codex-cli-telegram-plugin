import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Message } from 'grammy/types'

import { CodexInbox } from '../../src/codex/inbox.js'
import { ownerProvenance } from '../../src/codex/provenance.js'
import { mainThreadBusy, PersistBackoff, runQueuedTurn } from '../../src/codex/queued-turn.js'
import type { CodexEvent, Json } from '../../src/codex/rpc.js'
import { CodexSession, TurnRefusedError } from '../../src/codex/session.js'
import { TurnAdmission } from '../../src/codex/turn-admission.js'
import { classifyTurn, ownerOrigin } from '../../src/codex/turn-origin.js'

// The queue side of the turn gate (docs/design/turn-roles.md 4.1): one admission rule fed by the gate, one requeue
// of a refused start, one drain signal.

const dirs: string[] = []
const sessions: CodexSession[] = []
afterEach(() => {
  for (const session of sessions.splice(0)) session.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const message = (id: number, extra: Partial<Message> = {}): Message => ({
  message_id: id, date: 1, text: 'x', chat: { id: 42, type: 'private', first_name: 'O' },
  from: { id: 42, is_bot: false, first_name: 'O' }, ...extra,
} as Message)

function scripted(onAdmissible: () => void) {
  const root = mkdtempSync(join(tmpdir(), 'krot-queued-turn-'))
  dirs.push(root)
  const calls: Array<{ method: string; params: Json }> = []
  let turns = 0
  const session = new CodexSession({
    cwd: root, stateFile: join(root, 'thread.json'), env: process.env, sandbox: 'danger-full-access',
    command: [process.execPath, join(import.meta.dir, 'fake-app-server.ts'), 'chatgpt'],
    onAdmissible,
  }, () => {})
  sessions.push(session)
  const internals = session as unknown as { rpc: unknown; receive(event: CodexEvent): void }
  ;(internals.rpc as { close(): void }).close()
  internals.rpc = {
    close: () => {},
    request: async (method: string, params: Json) => {
      calls.push({ method, params })
      if (method === 'thread/start') return { thread: { id: 'main' }, approvalPolicy: 'never', sandbox: { type: 'dangerFullAccess' } }
      if (method === 'thread/read') return { thread: { id: 'main', status: { type: 'idle' } } }
      if (method === 'turn/start') return { turn: { id: 'turn-' + ++turns } }
      return {}
    },
  }
  const emit = (method: string, params: Json) => internals.receive({ method, params })
  return { session, root, calls, emit }
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 2))
  expect(check()).toBe(true)
}

test('R-opus-1 with Brain on, an owner message quoting foreign text during an active goal stays queued, sends nothing, and runs when the goal ends', async () => {
  let drain = () => {}
  const { session, root, calls, emit } = scripted(() => drain())
  const inbox = new CodexInbox(root, 42)
  const notices: string[] = []
  let runs = 0
  // The server's admission rule, fed by the gate through mainThreadBusy (server.ts startNext).
  const admission = new TurnAdmission({ running: () => mainThreadBusy(session), maintenance: () => false })
  const startNext = async () => {
    if (admission.blocker()) return
    const group = inbox.take()
    const first = group?.[0]
    if (!group || !first) return
    const origin = classifyTurn(group, 42, ownerProvenance, { brain: true, key: 'k', replyBotId: 7 })
    inbox.start(first.message_id, origin)
    try {
      const outcome = await runQueuedTurn(inbox, first.message_id, () => {
        runs += 1
        return session.run(String(first.text), [], id => inbox.assignTurn(first.message_id, id),
          ownerOrigin(origin) ? {} : { untrusted: true })
      })
      if (outcome.kind === 'done') inbox.finish(first.message_id)
    } catch {
      notices.push('Не удалось завершить задачу Codex.')
    }
  }
  drain = () => { void startNext() }
  await session.setGoal(await session.attachGoalThread(), 'active', 'Ship the release')
  expect(session.goalActive).toBe(true)
  const quoted = message(4, { text: 'Глянь это', entities: [{ type: 'blockquote', offset: 0, length: 4 }] })
  expect(inbox.receive(quoted, ownerProvenance)).toBe('accepted')
  await startNext()
  // Held by the admission rule: the gate was not even asked, nothing went to Codex, no notice.
  expect(runs).toBe(0)
  expect(calls.map(call => call.method)).not.toContain('turn/start')
  expect(inbox.isQueued(4)).toBe(true)
  expect(notices).toEqual([])
  // The goal ends: the gate's admissible signal drains the queue; the quote runs as foreign input in the owner's mode.
  emit('thread/goal/updated', { threadId: 'main', goal: { status: 'complete' } })
  await until(() => calls.some(call => call.method === 'turn/start'))
  expect(calls.find(call => call.method === 'turn/start')!.params)
    .toMatchObject({ approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } })
  await until(() => session.isRunning)
  expect(session.threadRole('main')).toBe('agent')
  expect(runs).toBe(1)
  expect(notices).toEqual([])
})

test('R-opus-2 a start refused by the gate goes back to the queue head without a failure notice', async () => {
  const root = mkdtempSync(join(tmpdir(), 'krot-queued-requeue-'))
  dirs.push(root)
  const inbox = new CodexInbox(root, 42)
  expect(inbox.receive(message(8), ownerProvenance)).toBe('accepted')
  expect(inbox.receive(message(9), ownerProvenance)).toBe('accepted')
  const group = inbox.take()!
  inbox.start(8, classifyTurn(group, 42, ownerProvenance, { brain: false, key: 'k' }))
  const notify: string[] = []
  const outcome = await runQueuedTurn(inbox, 8, () => Promise.reject(new TurnRefusedError('goal')))
    .catch(() => { notify.push('failed'); return undefined })
  expect(outcome).toEqual({ kind: 'held', reason: 'goal' })
  expect(notify).toEqual([])
  expect(inbox.active).toBeUndefined()
  expect(inbox.isQueued(8)).toBe(true)
  expect(inbox.take()!.map(item => item.message_id)).toEqual([8])
  inbox.take()
  inbox.start(8, classifyTurn(group, 42, ownerProvenance, { brain: false, key: 'k' }))
  // Any other failure is the caller's: no requeue, the error goes on.
  await expect(runQueuedTurn(inbox, 8, () => Promise.reject(new Error('Codex turn failed')))).rejects.toThrow('Codex turn failed')
  expect(inbox.isQueued(8)).toBe(false)
  // A turn Codex accepted (it has a turn id) is never requeued: it would run twice.
  inbox.assignTurn(8, 'turn-1')
  await expect(runQueuedTurn(inbox, 8, () => Promise.reject(new TurnRefusedError('busy')))).rejects.toBeInstanceOf(TurnRefusedError)
  expect(inbox.isQueued(8)).toBe(false)
})

test('review queued-turn.ts:18 a gate record write failure keeps the owner message queued and retries it with backoff', async () => {
  const root = mkdtempSync(join(tmpdir(), 'krot-queued-persist-'))
  dirs.push(root)
  const inbox = new CodexInbox(root, 42)
  expect(inbox.receive(message(8), ownerProvenance)).toBe('accepted')
  const group = inbox.take()!
  const claim = () => inbox.start(8, classifyTurn(group, 42, ownerProvenance, { brain: false, key: 'k' }))
  claim()
  const backoff = new PersistBackoff(1000, 60_000)
  const refused = () => Promise.reject(new TurnRefusedError('persist'))
  // Nothing was sent to Codex: the message goes back to the queue head with a retry delay (no admissible will come).
  expect(await runQueuedTurn(inbox, 8, refused, backoff)).toEqual({ kind: 'held', reason: 'persist', retryInMs: 1000 })
  expect(inbox.isQueued(8)).toBe(true)
  expect(inbox.active).toBeUndefined()
  expect(inbox.take()!.map(item => item.message_id)).toEqual([8])
  claim()
  expect(await runQueuedTurn(inbox, 8, refused, backoff)).toEqual({ kind: 'held', reason: 'persist', retryInMs: 2000 })
  // The delay grows to its cap and starts over after a start that went through.
  for (let i = 0; i < 10; i++) backoff.next()
  expect(backoff.next()).toBe(60_000)
  backoff.reset()
  expect(backoff.next()).toBe(1000)
  // While a delay runs nothing else may start the queue (the gate's admissible, the end of the task): only the
  // retry timer, which releases the hold first.
  const hold = new PersistBackoff(1000, 60_000)
  expect(hold.holding(0)).toBe(false)
  expect(hold.next(0)).toBe(1000)
  expect(hold.holding(0)).toBe(true)
  expect(hold.holding(999)).toBe(true)
  expect(hold.holding(1000)).toBe(false)
  hold.next(5000)
  hold.release()
  expect(hold.holding(5000)).toBe(false)
  hold.next(6000)
  hold.reset()
  expect(hold.holding(6000)).toBe(false)
  // An ordinary "not now" waits for the gate's admissible signal: no timer.
  inbox.take()
  claim()
  expect(await runQueuedTurn(inbox, 8, () => Promise.reject(new TurnRefusedError('busy')), backoff))
    .toEqual({ kind: 'held', reason: 'busy' })
})
