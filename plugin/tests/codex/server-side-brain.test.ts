import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Message } from 'grammy/types'

import { redactSecrets } from '../../src/safety/redact.js'
import { createBrainBridge } from '../../src/codex/brain-bridge.js'
import { hasMemoryCue } from '../../src/codex/brain-origin.js'
import { sideOwnerTurn } from '../../src/codex/format-reminder.js'
import { CodexInbox } from '../../src/codex/inbox.js'
import { hideLeaseCompletions } from '../../src/codex/lease.js'
import { SideRegistry, sideInstructions, taskTitle } from '../../src/codex/parallel.js'
import { agentBody, ownerProvenance } from '../../src/codex/provenance.js'
import { object } from '../../src/codex/rpc.js'
import { CodexSession } from '../../src/codex/session.js'
import { SideDeliveries, sideEndNotice } from '../../src/codex/side-delivery.js'
import { SideStatusCard, sideFirstStage, sideThinking } from '../../src/codex/side-status.js'
import { classifyTurn } from '../../src/codex/turn-origin.js'
import { fakeTelegramChat } from './fake-telegram-chat.js'

// Bind the production server callbacks like server-reply.test.ts, without starting a Telegram poller.
const server = readFileSync(join(import.meta.dir, '../../src/codex/server.ts'), 'utf8')
function section(start: string, end: string): string {
  const from = server.indexOf(start)
  const to = server.indexOf(end, from + start.length)
  if (from < 0 || to < 0) throw new Error('Could not locate server side-turn code')
  return server.slice(from, to)
}

const bindSide = new Function('deps', new Bun.Transpiler({ loader: 'ts' }).transformSync(`
  const { brain, codex, inbox, ownerId, sides, sideDeliveries, telegram, classifyTurn, redactSecrets, taskTitle,
    agentBody, SideStatusCard, sideFirstStage, sideThinking, sideInstructions, sideOwnerTurn, hasMemoryCue,
    hideLeaseCompletions, sideEndNotice, warnError, sideDone } = deps
  const brainScope = 'test', stopEpoch = 0, stopping = false, hudReady = false, goalActive = false
  const secrets = [], mainStartedAt = Date.now() - 180_000, ownerChat = String(ownerId)
  const plans = [{ content: 'Check the migration', status: 'in_progress' }]
  const sideCards = new Map()
  const formatReminderOn = true, agentChatInstructions = '', chatContext = () => ''
  const prepareMessages = async ([message]) => ({ kind: 'text', text: message.text, images: [] })
  const log = { info: () => {} }, send = async () => {}
  const sendFinalText = async (text, _origin, _files, _replyTo, _inboxId, onSent) => {
    const delivered = await telegram.sendMessage(ownerChat, text, {})
    onSent(delivered.message_id)
    return false
  }
  const recordBrainDelivery = async (ticket, outcome) => { if (ticket) await brain.turnDelivered(ticket, outcome) }
  const startNext = () => {}, resumeInbox = () => {}
  ${section('    const brainKey =', '    function brainRecovery(')}
  ${section('    function mainSummary()', '    function sideDone()')}
  ${section('    function launchSide(', '    // Owner Telegram input only.')}
  return launchSide
`))

const ownerId = 42
const mainTitle = 'Prepare the migration report'
function ownerMessage(message_id: number, text: string): Message.TextMessage {
  return { message_id, text, date: Math.floor(Date.now() / 1000),
    chat: { id: ownerId, type: 'private', first_name: 'Owner' },
    from: { id: ownerId, is_bot: false, first_name: 'Owner' } }
}

async function withBusyMain(check: (fixture: {
  side: (message: Message, reuse?: string) => Promise<void>
  requests: (method: string) => Record<string, unknown>[]
  mainThread: string | null
}) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'server-side-brain-'))
  const rpcLog = join(root, 'rpc.jsonl')
  const brain = createBrainBridge({ brainHome: join(root, 'brain'), scope: 'test' })
  const codex = new CodexSession({
    cwd: root, stateFile: join(root, 'thread.json'), env: { KROT_FAKE_LOG: rpcLog },
    command: [process.execPath, join(import.meta.dir, 'fake-app-server.ts')],
    onMain: id => brain.registerOwnerMain(id), aroundMainOpen: open => brain.mainOpen(open),
  }, () => {})
  const inbox = new CodexInbox(root, ownerId)
  const sides = new SideRegistry()
  const telegram = fakeTelegramChat().raw
  const sideDeliveries = new SideDeliveries()
  try {
    expect(brain.enabled).toBe(true)
    brain.attach(codex)
    await codex.initialize()
    expect((await codex.run('Previous main turn')).status).toBe('completed')
    const started = Promise.withResolvers<void>()
    const main = codex.run('wait', [], () => started.resolve())
    try {
      await Promise.race([started.promise, main.then(() => { throw new Error('The main turn ended before the side launch') })])
      inbox.receive(ownerMessage(1, mainTitle), ownerProvenance)
      inbox.take()
      const side = async (message: Message, reuse?: string) => {
        const done = Promise.withResolvers<void>()
        const errors: string[] = []
        const launch: unknown = bindSide({
          brain, codex, inbox, ownerId, sides, sideDeliveries, telegram, classifyTurn, redactSecrets,
          taskTitle, agentBody, SideStatusCard, sideFirstStage, sideThinking, sideInstructions, sideOwnerTurn,
          hasMemoryCue, hideLeaseCompletions, sideEndNotice, sideDone: done.resolve,
          warnError: (error: unknown, text: string) => { errors.push(`${text}: ${String(error)}`) },
        })
        if (typeof launch !== 'function') throw new Error('Could not bind the server side callback')
        expect(launch(message, reuse, ownerProvenance)).toBe(true)
        await done.promise
        expect(errors).toEqual([])
      }
      const requests = (method: string) => readFileSync(rpcLog, 'utf8').trim().split('\n')
        .map(line => object(JSON.parse(line))).filter(entry => entry.method === method).map(entry => object(entry.params))
      await check({ side, requests, mainThread: codex.currentThread })
    } finally {
      await codex.stop()
      await main
    }
  } finally {
    codex.close()
    rmSync(root, { recursive: true, force: true })
  }
}

function prompt(params: Record<string, unknown> | undefined): unknown {
  return Array.isArray(params?.input) ? object(params.input[0]).text : undefined
}

test('[R02] default Brain gives an owner side turn the live main task title, step and elapsed time', async () => {
  await withBusyMain(async ({ side, requests }) => {
    await side(ownerMessage(2, 'How far along is the report?'))
    expect(prompt(requests('turn/start').at(-1))).toContain(`«${mainTitle}», текущий шаг: «Check the migration», идёт 3 мин.`)
  })
})

test('[R14] default Brain opens an owner side as an ephemeral fork and reuses it for an owner reply', async () => {
  await withBusyMain(async ({ side, requests, mainThread }) => {
    await side(ownerMessage(2, 'How far along is the report?'))
    expect(requests('thread/fork')).toMatchObject([
      { threadId: mainThread, ephemeral: true, excludeTurns: true, lastTurnId: 'turn-1' },
    ])
    expect(requests('thread/start')).toHaveLength(1)
    const thread = requests('turn/start').at(-1)?.threadId
    if (typeof thread !== 'string' || thread === mainThread) throw new Error('The owner side thread was not opened')
    await side(ownerMessage(3, 'Add a short example'), thread)
    expect(requests('turn/start').at(-1)?.threadId).toBe(thread)
    expect(requests('thread/fork')).toHaveLength(1)
  })
})

test('[R14] default Brain keeps a quoted side reply out of the owner fork and hides the main summary', async () => {
  await withBusyMain(async ({ side, requests }) => {
    await side(ownerMessage(2, 'How far along is the report?'))
    const thread = requests('turn/start').at(-1)?.threadId
    if (typeof thread !== 'string') throw new Error('The owner side thread was not opened')
    await side({ ...ownerMessage(3, 'External note'), entities: [{ type: 'blockquote', offset: 0, length: 13 }] }, thread)
    expect(requests('thread/fork')).toHaveLength(1)
    expect(requests('thread/start')).toHaveLength(2)
    const quoted = requests('turn/start').at(-1)
    expect(quoted?.threadId).not.toBe(thread)
    expect(prompt(quoted)).toContain('«основная задача»')
    expect(prompt(quoted)).not.toContain(mainTitle)
    expect(prompt(quoted)).not.toContain('Check the migration')
  })
})
