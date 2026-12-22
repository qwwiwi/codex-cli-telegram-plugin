import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Message } from 'grammy/types'
import { classifyTurn, ownerOrigin, ownerWords } from '../../src/codex/turn-origin.js'
import { ownerProvenance, turnIntent } from '../../src/codex/provenance.js'
import { CodexInbox } from '../../src/codex/inbox.js'
import type { MediaInput } from '../../src/codex/media.js'
import { isTelegramForward } from '../../src/telegram/forward.js'
import { PersistBackoff, requeueRefused } from '../../src/codex/queued-turn.js'
import { VoiceResults } from '../../src/codex/voice-results.js'
import { TurnRefusedError } from '../../src/codex/session.js'

// Bind the production server callbacks without starting a Telegram poller.
const server = readFileSync(join(import.meta.dir, '../../src/codex/server.ts'), 'utf8')
function section(start: string, end: string): string {
  const from = server.indexOf(start)
  const to = server.indexOf(end, from + start.length)
  if (from < 0 || to < 0) throw new Error('Could not locate the server voice or stop path')
  return server.slice(from, to)
}

const rawBind = new Function('deps', new Bun.Transpiler({ loader: 'ts' }).transformSync(`
  const { message, prepareMessages, stopSide, startTurn, finishInbox, warnError,
    classifyOrigin, ownerOrigin = origin => origin, turnIntent = () => ({}), ownerWords = () => undefined,
    forwardRoute = () => undefined, recordMemory = async () => {}, complete = () => {},
    journalInput = () => {}, startSideTurn = startTurn, sent = async () => {}, realInbox, isTelegramForward, requeueRefused, persistBackoff, voiceResults,
    finishOrdinaryReply = async () => {}, forgotten = [], timers = [],
    ownerTurn = (_, parts) => parts.filter(Boolean).join(String.fromCharCode(10)) } = deps
  const noop = () => {}
  let task, cancelMedia, mainStartedAt, recoveringInbox, recoveryTimer, liveFollowUp, stopEpoch = 0, heldUntrusted = false
  // A fake clock: timers are recorded (callback, delay) and fired by the test.
  const setTimeout = (callback, delay) => { timers.push({ callback, delay }); return {} }
  const inboxRetryDelay = () => 1000
  const stopping = false, goalActive = false, ownerId = 42, selfRestartEnabled = false
  const restartHandoff = undefined, goalStarting = undefined, proxy = false
  const bridgeRestart = { cancel: noop }
  const ownerEffects = { withdrawPendingTask: noop, rememberBlocker: noop, settlePendingTask: noop, replyAttachments: (_, text) => ({ text, files: [] }) }
  const questions = { cancel: noop }, approvals = undefined, sides = { size: 1 }
  const codex = { stopSide, sideRunning: sides.size, stop: async () => false, run: startTurn, runSide: startSideTurn,
    forgetSubagents: () => { forgotten.push(true) } }
  const work = { begin: noop, finish: noop, hasBackground: false }
  const send = sent, finishMirror = noop, hudAnchor = { refresh: noop }
  const admission = { blocker: () => false }, queueNotices = { pickedUp: noop }, controls = {}
  // Parallel side promotion is outside this harness: startNext's call to it is a no-op here.
  const startQueuedSides = () => false
  const isRestartVerificationMessage = () => false
  // 958 item 1: the startup forward proof passed.
  const forwardGuard = { problem: undefined }
  const ready = [[message]]
  const inbox = realInbox ?? {
    take: () => ready.shift(), cancelContinuation: noop, clearForwardFocus: noop, forwardRoute, provenance: () => ({ origin: 'owner' }),
    start: noop, finish: finishInbox, complete,
  }
  const bot = { botInfo: { id: 7 } }
  const classifyTurn = classifyOrigin ?? (() => ({ origin: 'owner-direct', role: 'owner', isolate: false }))
  const questionFallback = () => ({ take: noop })
  const brainKey = () => 'test:1', brainInput = (...args) => journalInput(...args)
  const brain = { enabled: !classifyOrigin, execution: () => ({ run: run => run() }) }
  const formatReminderOn = false
  const leases = { instructions: noop, finalReply: text => text, completion: () => ({ complete: async text => text }) }
  const chatContext = noop, hasMedia = () => false
  const learning = undefined, memory = undefined
  const config = { ask_user_question: { enabled: false } }
  const autonomyInstructions = '', renderEyes = { takeNote: noop }, agentChatInstructions = noop
  const agentChat = { flush: async () => {}, componentDelivery: noop, componentTexts: noop }
  const continuationReply = async () => {}
  const finalAfterComponents = () => 'keep'
  const bridgeRestartReply = text => ({ text, requested: false })
  const identity = text => text
  const hideContinuationMarker = identity, hideQuestionMarker = identity, hideLeaseCompletions = identity
  const secrets = [], redactSecrets = identity, resolveAskGuardMode = noop
  const log = { info: noop }, recordBrainDelivery = async () => {}
  ${section('    function cancelPendingBridgeRestart()', '    async function handleMemory(')}
  ${section('    function startNext()', '    for (const [id, messages] of Object.entries(inbox.recoveredAlbums))')}
  return action => {
    if (action === 'stop') return stop()
    if (action === 'pending') return task
    startNext()
    return task
  }
`))
const bind = (deps: Record<string, unknown>): unknown => rawBind({
  isTelegramForward, requeueRefused, persistBackoff: new PersistBackoff(), voiceResults: new VoiceResults(), ...deps,
})

test('/stop prevents a transcribed owner voice from starting a turn', async () => {
  const message: Message.VoiceMessage = {
    message_id: 1, date: 1,
    chat: { id: 42, type: 'private', first_name: 'Owner' },
    from: { id: 42, is_bot: false, first_name: 'Owner' },
    voice: { file_id: 'voice', file_unique_id: 'voice', duration: 1 },
  }
  const transcription = Promise.withResolvers<MediaInput>()
  const finished: number[] = []
  const warnings: unknown[] = []
  const forgotten: boolean[] = []
  let transcribing = false
  let turnStarts = 0
  const run: unknown = bind({
    message,
    prepareMessages: () => {
      transcribing = true
      return transcription.promise
    },
    startTurn: async () => {
      turnStarts++
      return { status: 'interrupted', text: '' }
    },
    finishInbox: (id: number) => { finished.push(id) },
    warnError: (error: unknown) => { warnings.push(error) },
    forgotten,
  })
  if (typeof run !== 'function') throw new Error('Could not bind the server voice and stop callbacks')

  const voice = run('voice')
  expect(transcribing).toBe(true)
  const stop = run('stop')
  await stop
  // The old confirmation card skipped transcripts over 2,000 characters.
  const transcript = 'Check the report. '.repeat(125)
  transcription.resolve({ kind: 'input', text: transcript, images: [], ownerTranscript: transcript })
  await voice
  expect(warnings).toEqual([])
  expect(turnStarts).toBe(0)
  expect(finished).toEqual([message.message_id])
  // S3b: /stop during attachment preparation never reaches codex.stop(), yet it forgets the subagents.
  expect(forgotten).toEqual([true])
})

test('S1: a forwarded command runs on the main thread, never a side thread, and reaches no owner memory writer', async () => {
  const message: Message = {
    message_id: 1, date: 1,
    chat: { id: 42, type: 'private', first_name: 'Owner' },
    from: { id: 42, is_bot: false, first_name: 'Owner' },
    text: '/memory approve 1',
    forward_origin: { type: 'hidden_user', date: 1, sender_user_name: 'Hidden author' },
  }
  const attempts: string[] = []
  const prompts: string[] = []
  const replies: string[] = []
  const warnings: unknown[] = []
  const observed: unknown[] = []
  const options: unknown[] = []
  const run = bind({
    message, classifyOrigin: classifyTurn, ownerOrigin, ownerWords, turnIntent,
    prepareMessages: async () => ({ kind: 'input', text: 'Пересланное сообщение: данные третьей стороны', images: [] }),
    startTurn: async (prompt: string, _images: unknown, _save: unknown, turnOptions: unknown) => {
      attempts.push('main'); prompts.push(prompt); options.push(turnOptions); return { status: 'completed', text: 'Ответ' }
    },
    startSideTurn: async () => { attempts.push('side'); return { status: 'completed', text: 'Ответ', threadId: 'side' } },
    journalInput: (_message: unknown, _origin: unknown, input: unknown) => { observed.push(input) },
    recordMemory: async () => { attempts.push('legacy memory') },
    complete: (_id: number, reply: { text: string }) => { replies.push(reply.text) },
    warnError: (error: unknown) => { warnings.push(error) },
  }) as (action: string) => Promise<void>
  await run('message')
  expect(warnings).toEqual([])
  expect(attempts).toEqual(['main'])
  expect(prompts[0]).toContain('Пересланное сообщение: данные третьей стороны')
  // S1b: the forward's turn is restricted (approvals never, every approval declined); see session-untrusted.
  expect(options).toMatchObject([{ untrusted: true }])
  expect(replies).toEqual(['Ответ'])
  expect(observed).toEqual([undefined])
})

test('S1: a forward and the question after it both run as main-thread turns of the real inbox', async () => {
  const post: Message = {
    message_id: 1, date: 1,
    chat: { id: 42, type: 'private', first_name: 'Owner' },
    from: { id: 42, is_bot: false, first_name: 'Owner' },
    text: 'A forwarded post',
    forward_origin: { type: 'hidden_user', date: 1, sender_user_name: 'Hidden author' },
  }
  const { forward_origin: _origin, ...ownerMessage } = post
  const question: Message = { ...ownerMessage, message_id: 2, text: 'О чём он?' }
  const root = mkdtempSync(join(tmpdir(), 'krot-forward-dispatch-'))
  const attempts: string[] = []
  const sent: string[] = []
  const warnings: unknown[] = []
  const inbox = new CodexInbox(root, 42)
  const run = bind({
    realInbox: inbox, classifyOrigin: classifyTurn, ownerOrigin, ownerWords, turnIntent,
    prepareMessages: async ([message]: Message[]) => ({ kind: 'input', text: message!.text, images: [] }),
    startTurn: async (prompt: string, _images: unknown, _save: unknown, turnOptions: { untrusted?: boolean }) => {
      attempts.push('main:' + prompt + (turnOptions.untrusted ? ':restricted' : ''))
      return { status: 'completed', text: 'Ответ' }
    },
    startSideTurn: async () => { attempts.push('side'); return { status: 'completed', text: 'Ответ', threadId: 'side' } },
    finishOrdinaryReply: async () => {
      const id = inbox.active?.messages[0]?.message_id
      if (id !== undefined) inbox.finish(id)
    },
    sent: async (text: string) => { sent.push(text) },
    warnError: (error: unknown) => { warnings.push(error) },
  }) as (action: string) => Promise<void>
  try {
    expect(inbox.receive(post, ownerProvenance)).toBe('accepted')
    expect(inbox.receive(question, ownerProvenance)).toBe('accepted')
    await run('message')
    for (let wait = 0; wait < 20 && attempts.length < 2; wait++) await run('pending')
    await run('pending')
    expect(warnings).toEqual([])
    expect(sent).toEqual([])
    expect(attempts).toEqual(['main:A forwarded post:restricted', 'main:О чём он?'])
    expect(inbox.active).toBeUndefined()
    expect(inbox.guestThreads()).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('review server.ts:2907 a crash while the start waits in preflight keeps the owner message: it runs again after the restart', async () => {
  const message: Message = {
    message_id: 5, date: 1,
    chat: { id: 42, type: 'private', first_name: 'Owner' },
    from: { id: 42, is_bot: false, first_name: 'Owner' },
    text: 'Собери отчёт',
  }
  const root = mkdtempSync(join(tmpdir(), 'krot-preflight-crash-'))
  const inbox = new CodexInbox(root, 42)
  // The inbox file as a restarted bridge reads it, after its recovery requeued what never reached Codex.
  const afterCrash = () => {
    const recovered = new CodexInbox(root, 42)
    recovered.retryClaim()
    return recovered.isQueued(message.message_id)
  }
  const seen: Array<[string, boolean]> = []
  const run = bind({
    realInbox: inbox, classifyOrigin: classifyTurn, ownerOrigin, ownerWords, turnIntent,
    prepareMessages: async ([item]: Message[]) => ({ kind: 'input', text: item!.text, images: [] }),
    startTurn: async (_prompt: string, _images: unknown, _save: unknown, turnOptions: { onSend?: () => void }) => {
      // The gate's preflight read is still out: nothing was sent to Codex yet.
      seen.push(['preflight', afterCrash()])
      turnOptions.onSend?.()
      // turn/start is on the wire: a restart can no longer tell whether Codex took it.
      seen.push(['sent', afterCrash()])
      return { status: 'completed', text: 'Готово' }
    },
    finishOrdinaryReply: async () => {
      const id = inbox.active?.messages[0]?.message_id
      if (id !== undefined) inbox.finish(id)
    },
    warnError: () => {},
  }) as (action: string) => Promise<void>
  try {
    expect(inbox.receive(message, ownerProvenance)).toBe('accepted')
    await run('message')
    await run('pending')
    expect(seen).toEqual([['preflight', true], ['sent', false]])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('opus B1 M3b/M3c/M3d: a start refused for an unwritable gate record waits for its backoff timer, which restarts the queue', async () => {
  const message: Message = {
    message_id: 9, date: 1,
    chat: { id: 42, type: 'private', first_name: 'Owner' },
    from: { id: 42, is_bot: false, first_name: 'Owner' },
    text: 'Проверь логи',
  }
  const root = mkdtempSync(join(tmpdir(), 'krot-persist-backoff-'))
  const inbox = new CodexInbox(root, 42)
  const timers: Array<{ callback: () => void; delay: number }> = []
  let starts = 0
  const warnings: unknown[] = []
  const run = bind({
    realInbox: inbox, classifyOrigin: classifyTurn, ownerOrigin, ownerWords, turnIntent, timers,
    prepareMessages: async ([item]: Message[]) => ({ kind: 'input', text: item!.text, images: [] }),
    startTurn: async () => {
      starts++
      if (starts === 1) throw new TurnRefusedError('persist')
      return { status: 'completed', text: 'Готово' }
    },
    finishOrdinaryReply: async () => {
      const id = inbox.active?.messages[0]?.message_id
      if (id !== undefined) inbox.finish(id)
    },
    warnError: (error: unknown) => { warnings.push(error) },
  }) as (action: string) => Promise<void>
  try {
    expect(inbox.receive(message, ownerProvenance)).toBe('accepted')
    await run('message')
    await run('pending')
    expect(warnings).toEqual([])
    // Refused: the message is back at the head of the queue and one retry timer is armed (M3b).
    expect(starts).toBe(1)
    expect(inbox.isQueued(message.message_id)).toBe(true)
    expect(timers.map(timer => timer.delay)).toEqual([1000])
    // The gate's admissible signal or the end of the task call startNext at once: the hold keeps it waiting (M3c).
    await run('message')
    await run('pending')
    expect(starts).toBe(1)
    // The timer fires: it releases the hold and starts the queue itself (M3d).
    timers[0]!.callback()
    await run('pending')
    expect(starts).toBe(2)
    expect(inbox.isQueued(message.message_id)).toBe(false)
    expect(inbox.active).toBeUndefined()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
