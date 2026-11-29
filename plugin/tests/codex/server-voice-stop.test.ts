import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Message } from 'grammy/types'
import { classifyTurn, ownerOrigin, ownerWords } from '../../src/codex/turn-origin.js'
import { ownerProvenance, turnIntent } from '../../src/codex/provenance.js'
import { CodexInbox } from '../../src/codex/inbox.js'
import { CodexSession } from '../../src/codex/session.js'
import type { MediaInput } from '../../src/codex/media.js'

// Bind the production server callbacks without starting a Telegram poller.
const server = readFileSync(join(import.meta.dir, '../../src/codex/server.ts'), 'utf8')
function section(start: string, end: string): string {
  const from = server.indexOf(start)
  const to = server.indexOf(end, from + start.length)
  if (from < 0 || to < 0) throw new Error('Could not locate the server voice or stop path')
  return server.slice(from, to)
}

const bind = new Function('deps', new Bun.Transpiler({ loader: 'ts' }).transformSync(`
  const { message, prepareMessages, stopSide, startTurn, finishInbox, warnError,
    classifyOrigin, ownerOrigin = origin => origin, turnIntent = () => ({}), ownerWords = () => undefined,
    forwardRoute = () => undefined, recordMemory = async () => {}, complete = () => {},
    journalInput = () => {}, startSideTurn = startTurn, sent = async () => {}, realInbox } = deps
  const noop = () => {}
  let task, cancelMedia, mainStartedAt, recoveringInbox, recoveryTimer, stopEpoch = 0
  const setTimeout = () => {}
  const inboxRetryDelay = () => 1000
  const stopping = false, goalActive = false, ownerId = 42, selfRestartEnabled = false
  const restartHandoff = undefined, goalStarting = undefined, proxy = false
  const bridgeRestart = { cancel: noop }
  const ownerEffects = { withdrawPendingTask: noop, rememberBlocker: noop, replyAttachments: (_, text) => ({ text, files: [] }) }
  const questions = { cancel: noop }, approvals = undefined, sides = { size: 1 }
  const codex = { stopSide, sideRunning: sides.size, stop: async () => false, run: startTurn, runSide: startSideTurn }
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
  const ownerTurn = noop, sideOwnerTurn = (_, parts) => parts.join(String.fromCharCode(10)), formatReminderOn = false
  const leases = { instructions: noop, finalReply: text => text, completion: () => ({ complete: async text => text }) }
  const chatContext = noop, hasMedia = () => false
  const learning = undefined, memory = undefined
  const config = { ask_user_question: { enabled: false } }
  const autonomyInstructions = '', renderEyes = { takeNote: noop }, agentChatInstructions = noop
  const agentChat = { flush: async () => {}, componentDelivery: noop, componentTexts: noop }
  const finishOrdinaryReply = async () => {}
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

test('/stop prevents a transcribed owner voice from starting a turn while the side stop is pending', async () => {
  const message: Message.VoiceMessage = {
    message_id: 1, date: 1,
    chat: { id: 42, type: 'private', first_name: 'Owner' },
    from: { id: 42, is_bot: false, first_name: 'Owner' },
    voice: { file_id: 'voice', file_unique_id: 'voice', duration: 1 },
  }
  const transcription = Promise.withResolvers<MediaInput>()
  const sideStopStarted = Promise.withResolvers<void>()
  const sideStop = Promise.withResolvers<boolean>()
  const finished: number[] = []
  const warnings: unknown[] = []
  let transcribing = false
  let turnStarts = 0
  const run: unknown = bind({
    message,
    prepareMessages: () => {
      transcribing = true
      return transcription.promise
    },
    stopSide: () => {
      sideStopStarted.resolve()
      return sideStop.promise
    },
    startTurn: async () => {
      turnStarts++
      return { status: 'interrupted', text: '' }
    },
    finishInbox: (id: number) => { finished.push(id) },
    warnError: (error: unknown) => { warnings.push(error) },
  })
  if (typeof run !== 'function') throw new Error('Could not bind the server voice and stop callbacks')

  const voice = run('voice')
  expect(transcribing).toBe(true)
  const stop = run('stop')
  try {
    await sideStopStarted.promise
    // The old confirmation card skipped transcripts over 2,000 characters.
    const transcript = 'Check the report. '.repeat(125)
    transcription.resolve({ kind: 'input', text: transcript, images: [], ownerTranscript: transcript })
    await voice
    expect(warnings).toEqual([])
    expect(turnStarts).toBe(0)
    expect(finished).toEqual([message.message_id])
  } finally {
    sideStop.resolve(true)
    await stop
  }
})

test('a forwarded command and its follow-up never reach either owner memory writer', async () => {
  const first: Message = {
    message_id: 1, date: 1,
    chat: { id: 42, type: 'private', first_name: 'Owner' },
    from: { id: 42, is_bot: false, first_name: 'Owner' },
    text: '/memory approve 1',
    forward_origin: { type: 'hidden_user', date: 1, sender_user_name: 'Hidden author' },
  }
  for (const [message, route] of [
    [first, { kind: 'forward' }],
    [{ ...first, message_id: 2, text: 'Запомни автора', forward_origin: undefined }, { kind: 'follow-up' }],
  ] as const) {
    const attempts: string[] = []
    const replies: string[] = []
    const warnings: unknown[] = []
    const sidePrompts: string[] = []
    const observed: unknown[] = []
    const run = bind({
      message, classifyOrigin: classifyTurn, ownerOrigin, ownerWords, turnIntent,
      forwardRoute: () => route,
      prepareMessages: async () => ({ kind: 'input', text: message.text, images: [] }),
      startTurn: async () => { attempts.push('main'); return { status: 'completed', text: 'Ответ' } },
      startSideTurn: async (prompt: string) => {
        sidePrompts.push(prompt)
        return { status: 'completed', text: 'Ответ', threadId: 'forward-thread' }
      },
      journalInput: (_message: unknown, _origin: unknown, input: unknown) => { observed.push(input) },
      recordMemory: async () => { attempts.push('legacy memory') },
      complete: (_id: number, reply: { text: string }) => { replies.push(reply.text) },
      warnError: (error: unknown) => { warnings.push(error) },
    })
    await run('message')
    expect(warnings).toEqual([])
    expect(replies).toEqual(['Ответ'])
    expect(attempts).toEqual([])
    expect(sidePrompts[0]).toContain('уточни, какой пост имеется в виду')
    expect(observed).toEqual([undefined])
  }
})

test('N5: the inbox dispatch asks for a resend after forward startup fails without starting any turn', async () => {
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
  const opening = Promise.withResolvers<void>()
  const startup = Promise.withResolvers<never>()
  const startupError = new Error('thread/start failed')
  const inbox = new CodexInbox(root, 42)
  const session = new CodexSession({
    cwd: root, stateFile: join(root, 'thread.json'), env: process.env,
    command: [process.execPath, join(import.meta.dir, 'fake-app-server.ts'), 'chatgpt'],
  }, () => {})
  const fakeRpc = {
    close: () => {},
    request: (method: string) => {
      attempts.push(method)
      if (method !== 'thread/start') throw new Error('Unexpected RPC: ' + method)
      opening.resolve()
      return startup.promise
    },
  }
  const internals = session as unknown as { rpc: { close(): void } }
  internals.rpc.close()
  internals.rpc = fakeRpc
  const run = bind({
    realInbox: inbox, classifyOrigin: classifyTurn, ownerOrigin, ownerWords, turnIntent,
    prepareMessages: async ([message]: Message[]) => {
      attempts.push('prepare:' + message!.message_id)
      return { kind: 'input', text: message!.text, images: [] }
    },
    startTurn: session.run.bind(session),
    startSideTurn: session.runSide.bind(session),
    recordMemory: async () => { attempts.push('legacy memory') },
    sent: async (text: string) => { sent.push(text) },
    warnError: (error: unknown) => { warnings.push(error) },
  })
  try {
    expect(inbox.receive(post, ownerProvenance)).toBe('accepted')
    const forward = run('message')
    await Promise.race([opening.promise, forward])
    expect(attempts).toEqual(['prepare:1', 'thread/start'])
    expect(inbox.receive(question, ownerProvenance)).toBe('accepted')
    startup.reject(startupError)
    await forward
    await run('pending')
    expect(sent).toEqual([
      'Не удалось завершить задачу Codex.',
      'Не удалось открыть обсуждение пересланного сообщения. Перешли нужный пост ещё раз.',
    ])
    expect(warnings).toEqual([startupError])
    expect(attempts).toEqual(['prepare:1', 'thread/start'])
    expect(inbox.active).toBeUndefined()
    expect(inbox.take()).toBeUndefined()
  } finally {
    session.close()
    rmSync(root, { recursive: true, force: true })
  }
})
