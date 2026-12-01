import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Message } from 'grammy/types'

import { accessCommand } from '../../src/access/index.js'
import { isOwnerPrivateChat } from '../../src/codex/brain-origin.js'
import { MEMORY_REFUSED, MEMORY_WRITE_REFUSED, mayRunMemoryCommand } from '../../src/codex/brain-commands.js'
import { steerWhileBusy, withoutForeignReply } from '../../src/codex/busy-routing.js'
import { isChatAction, requestedChatAction } from '../../src/codex/chat-actions.js'
import { isBuiltInCommand, parseCodexCommand } from '../../src/codex/commands.js'
import { followUpInstructions, ownerTaskWithdrawn } from '../../src/codex/continuation.js'
import { CodexInbox } from '../../src/codex/inbox.js'
import { hasMedia } from '../../src/codex/media.js'
import { agentProvenance, ownerProvenance } from '../../src/codex/provenance.js'
import { ownerRequestedBridgeRestart, restartOwnerText } from '../../src/codex/restart-bridge.js'
import { classifyTurn, ownerOrigin } from '../../src/codex/turn-origin.js'
import { isCodexUpdateRequest } from '../../src/codex/update-commands.js'
import { hasRichBody, unhandledContentKeys } from '../../src/telegram/handlers.js'
import { isTelegramForward } from '../../src/telegram/forward.js'

// The production owner-message handler of server.ts (bot.on('message'), after the access gate) and the routing
// functions it calls (steersNow, steerClaimed, acceptInput), bound without a Telegram poller over a real inbox.

const server = readFileSync(join(import.meta.dir, '../../src/codex/server.ts'), 'utf8')
function section(start: string, end: string): string {
  const from = server.indexOf(start)
  const to = server.indexOf(end, from + start.length)
  if (from < 0 || to < 0) throw new Error('Could not locate ' + start.trim())
  return server.slice(from, to)
}
const routing = section('    // Single session: a message that cannot join the running turn waits silently',
  '    // `origin`: the asking turn')
const handlerBody = section('      // Flag off, or the gate said owner: only the owner\'s own private chat continues.',
  '\n    function prepareMessages(').replace(/\n {4}\}\)\s*$/u, '')

const rawBind = new Function('deps', new Bun.Transpiler({ loader: 'ts' }).transformSync(`
  const { inbox, codex, calls, flags, imports } = deps
  const { accessCommand, isOwnerPrivateChat, MEMORY_REFUSED, MEMORY_WRITE_REFUSED, mayRunMemoryCommand, steerWhileBusy,
    withoutForeignReply, isChatAction, requestedChatAction, isBuiltInCommand, parseCodexCommand, followUpInstructions,
    ownerTaskWithdrawn, hasMedia, ownerProvenance, ownerRequestedBridgeRestart, restartOwnerText, classifyTurn, ownerOrigin,
    isCodexUpdateRequest, hasRichBody, unhandledContentKeys, isTelegramForward } = imports
  const noop = () => {}
  const stopping = false, ownerId = 42, ownerChat = '42', selfRestartEnabled = false, proxy = false, hudReady = false
  let stopEpoch = 0
  const recoveringInbox = flags.recoveringInbox
  const bot = { botInfo: { id: 7, username: 'krot_bot' } }
  const config = {}, agentName = 'Codex', agentChatInstructions = ''
  const brain = { enabled: false }, brainKey = () => 'test:1'
  const access = undefined, groups = undefined
  const hudAnchor = { ownerMessage: noop }
  const albums = { push: noop }
  const questionStore = { clear: noop }, syncBrainQuestions = noop
  const questions = { reply: () => false }
  const commands = { accepts: () => true }
  const log = { info: noop, warn: (text) => calls.push('warn:' + text) }
  const gateTelegramMessage = () => ({ kind: 'allow' })
  const acknowledge = noop
  const chatContext = () => ''
  const warnError = (_error, text) => calls.push('warnError:' + text)
  const send = async (text) => { calls.push('send:' + text) }
  const stop = async () => { calls.push('stop') }
  const startNext = () => { calls.push('startNext') }
  const handleCommand = async (name, args) => { calls.push('command:' + name + (args ? ' ' + args : '')) }
  const enqueueCustomCommand = async () => false
  const applyChatAction = async (name) => { calls.push('chatAction:' + name) }
  const prepareMessages = async (messages) => ({ kind: 'input', text: messages[0].text ?? '', images: [] })
  ${routing}
  return async ctx => {
    ${handlerBody}
  }
`))

type Handler = (ctx: { message: Message; from: Message['from']; chat: Message['chat'] }) => Promise<void>

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function harness(options: { steerable?: string; recoveringInbox?: boolean; steer?: () => Promise<boolean> } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'krot-handler-'))
  dirs.push(root)
  const inbox = new CodexInbox(root, 42)
  const calls: string[] = []
  const codex = {
    steerableTurn: options.steerable,
    steer: async (text: string) => { calls.push('steer'); return options.steer ? options.steer() : true },
  }
  const handler = rawBind({
    inbox, codex, calls, flags: { recoveringInbox: options.recoveringInbox ?? false },
    imports: {
      accessCommand, isOwnerPrivateChat, MEMORY_REFUSED, MEMORY_WRITE_REFUSED, mayRunMemoryCommand, steerWhileBusy,
      withoutForeignReply, isChatAction, requestedChatAction, isBuiltInCommand, parseCodexCommand, followUpInstructions,
      ownerTaskWithdrawn, hasMedia, ownerProvenance, ownerRequestedBridgeRestart, restartOwnerText, classifyTurn, ownerOrigin,
      isCodexUpdateRequest, hasRichBody, unhandledContentKeys, isTelegramForward,
    },
  }) as Handler
  const deliver = (message: Message) => handler({ message, from: message.from, chat: message.chat })
  return { inbox, calls, deliver }
}

const owner = { id: 42, is_bot: false, first_name: 'Owner' } as const
const chat = { id: 42, type: 'private', first_name: 'Owner' } as const
let nextId = 100
const text = (body: string, forwarded = false): Message => ({
  message_id: nextId++, date: 1, chat, from: owner, text: body,
  ...(forwarded ? { forward_origin: { type: 'hidden_user' as const, date: 1, sender_user_name: 'Someone' } } : {}),
})

test('the harness drives the production handler: the owner\'s own /restart, «остановись» and «обнови кодекс» act', async () => {
  const { calls, deliver } = harness()
  await deliver(text('/restart'))
  await deliver(text('остановись'))
  await deliver(text('обнови кодекс'))
  expect(calls).toEqual(['command:restart', 'stop', 'command:update codex'])
})

test('opus B1 M5a/M5c/M5d: a forwarded /restart, /new, «остановись», «отмени» or «обнови кодекс» runs no owner command; it is queued as data', async () => {
  const { inbox, calls, deliver } = harness()
  const messages = [text('/restart', true), text('/new', true), text('остановись', true), text('отмени', true), text('обнови кодекс', true)]
  for (const message of messages) await deliver(message)
  expect(calls.filter(call => call.startsWith('command:') || call === 'stop')).toEqual([])
  for (const message of messages) expect(inbox.isQueued(message.message_id)).toBe(true)
})

test('opus B2: while the restart recovery runs, an owner message is queued, never steered into the recovered turn', async () => {
  const { inbox, calls, deliver } = harness({ steerable: 't-recovered', recoveringInbox: true })
  const message = text('и ещё вот это')
  await deliver(message)
  await Bun.sleep(5)
  expect(calls).not.toContain('steer')
  expect(inbox.uncertainFollowUp).toBeUndefined()
  expect(inbox.isQueued(message.message_id)).toBe(true)
  // Without the recovery the same message joins the running owner turn.
  const live = harness({ steerable: 't-live' })
  await live.deliver(text('и ещё вот это'))
  await Bun.sleep(5)
  expect(live.calls).toContain('steer')
})

test('review server.ts:2437 a full queue never drops an owner message and the bot writes no notice of its own', async () => {
  const { inbox, calls, deliver } = harness()
  const messages = Array.from({ length: 20 }, (_, index) => text('сообщение ' + index))
  for (const message of messages) await deliver(message)
  expect(calls.filter(call => call.startsWith('send:'))).toEqual([])
  for (const message of messages) expect(inbox.isQueued(message.message_id)).toBe(true)
  // Input from another agent still meets the limit.
  const agent = { ...text('agent'), message_id: -5 }
  expect(inbox.receive(agent, agentProvenance('peer'))).toBe('full')
})
