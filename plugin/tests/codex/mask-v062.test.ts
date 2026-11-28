// v0.6.2 masking: words registered after a reply was prepared. The queue file (rescrubbed at registration and on
// every save), the seam between two real messages of a tool reply, and a staged reply.txt document.
import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'

import { sendTextReply, type SendMessageOpts, type TelegramApi } from '../../src/channel/tools.js'
import { createTelegramStack } from '../../src/codex/telegram-stack.js'
import { mainOrigin } from '../../src/codex/turn-origin.js'
import { createLogger } from '../../src/log.js'
import { Outbox, type OutboxSendFn } from '../../src/safety/outbox.js'
import { FAKE_TOKEN, fakeBotApi, type FakeBotApi } from './fake-bot-api.js'

const WORD = 'MASKME'
const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const quiet = new Writable({ write(_chunk, _encoding, done) { done() } })
const log = createLogger('mask-v062-test', { stream: quiet })

function queueFile(dir: string): string {
  return readFileSync(join(dir, 'outbox.json'), 'utf8')
}

function openOutbox(dir: string, secrets: string[], sendFn: OutboxSendFn): Outbox {
  return new Outbox({ stateDir: dir, log, now: () => 0, secrets, sendFn })
}

const question = { code: 'OQ_TEST', snippet: 'Ключ MASKME подходит?' }

// ─── (a) the queue file ──────────────────────────────────────────────────────

test('[a] a word registered while replies wait is scrubbed from the queue file at registration', () => {
  const dir = tempDir('krot-v062-outbox-')
  const secrets: string[] = []
  const outbox = openOutbox(dir, secrets, async () => ({ message_id: 1 }))
  outbox.enqueue('1', 'Ключ MASKME подходит?', { ownerReply: true }, 60, { origin: mainOrigin('main'), question })
  outbox.enqueue('1', 'второй MASKME ответ', { ownerReply: true }, 60)
  expect(queueFile(dir)).toContain(WORD)
  secrets.push(WORD)
  outbox.rescrub()
  // Plans and the question snippet on disk, before any send was even attempted.
  expect(queueFile(dir)).not.toContain(WORD)
  expect(outbox.snapshot().map(item => item.plan.text)).toEqual(['Ключ [REDACTED] подходит?', 'второй [REDACTED] ответ'])
  expect(outbox.snapshot()[0]?.question?.snippet).toBe('Ключ [REDACTED] подходит?')
})

test('[a] a flush saves a waiting reply masked (plan and snippet) before its send is awaited', async () => {
  const dir = tempDir('krot-v062-outbox-')
  const secrets: string[] = []
  const wire: { text: string; opts: SendMessageOpts }[] = []
  let release: (() => void) | undefined
  const outbox = openOutbox(dir, secrets, async (_chat, text, opts) => {
    wire.push({ text, opts })
    // The word is registered while the first reply is on the wire; the second request then hangs.
    if (wire.length === 1) secrets.push(WORD)
    if (wire.length === 2) await new Promise<void>(resolve => { release = resolve })
    return { message_id: wire.length }
  })
  outbox.enqueue('1', 'первый', { ownerReply: true }, 0)
  outbox.enqueue('1', 'Ключ MASKME подходит?', { ownerReply: true }, 0, { origin: mainOrigin('main'), question })
  const flushing = outbox.flushDue(1_000)
  for (let tick = 0; tick < 20 && release === undefined; tick++) await Promise.resolve()
  expect(wire.map(message => message.text)).toEqual(['первый', 'Ключ [REDACTED] подходит?'])
  expect(queueFile(dir)).not.toContain(WORD)
  release?.()
  await flushing
})

// ─── (b) the seam between two real messages of a tool reply ─────────────────

const apis: FakeBotApi[] = []
afterEach(() => { for (const api of apis.splice(0)) api.stop() })

function telegramStack(secrets: string[]): { api: FakeBotApi; telegram: ReturnType<typeof createTelegramStack> } {
  const api = fakeBotApi()
  apis.push(api)
  return { api, telegram: createTelegramStack({ bot: api.bot, token: FAKE_TOKEN, log, secrets, deadLetter: () => undefined }) }
}

test('[b] a word that the next piece would complete across the seam of two sent messages is kept apart', async () => {
  const secrets: string[] = []
  const { api, telegram } = telegramStack(secrets)
  const raw = telegram.safeTelegram
  // Piece 0 ends right after `MASKME`; once it landed, `MASKME]` and `MASKME[` are registered.
  const registering: TelegramApi = { ...raw, async sendMessage(chat, text, opts) {
    const sent = await raw.sendMessage(chat, text, opts)
    if (secrets.length === 0) secrets.push('MASKME]', 'MASKME[')
    return sent
  } }
  await sendTextReply(registering, '42', 'x '.repeat(1997) + 'MASKME] tail', 'text', { secrets }, [])
  const texts = api.calls.filter(call => call.method === 'sendMessage').map(call => String(call.payload.text))
  expect(texts).toHaveLength(2)
  expect(texts[0]!.endsWith('MASKME')).toBe(true)
  // What the owner reads is the two messages one after the other: no listed word spans their boundary.
  const shown = texts.join('')
  for (const word of secrets) expect(shown).not.toContain(word)
  expect(texts[1]!.endsWith('[REDACTED] tail')).toBe(true)
})

// ─── (c) a staged reply.txt document ─────────────────────────────────────────

test('[c] a reply document staged behind an earlier same-chat send is masked with the word registered meanwhile', async () => {
  const secrets: string[] = []
  const { api, telegram } = telegramStack(secrets)
  const release = api.holdNext('sendMessage')
  const earlier = telegram.safeTelegram.sendMessage('42', 'раньше', {})
  // A blank run past the message limit right after a line break: no message cut fits, so it goes as reply.txt.
  const reply = sendTextReply(telegram.safeTelegram, '42', 'A MASKME\n\n' + ' '.repeat(8000) + 'B', 'text',
    { secrets }, [])
  // The document is staged and waits behind the held send; the word is registered now.
  for (let tick = 0; tick < 50 && !api.calls.some(call => call.method === 'sendMessage'); tick++) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(api.calls.some(call => call.method === 'sendDocument')).toBe(false)
  secrets.push(WORD)
  release()
  await earlier
  await reply
  const upload = api.calls.find(call => call.method === 'sendDocument')
  expect(upload?.files).toEqual(['reply.txt'])
  expect(upload?.fileTexts?.[0]).toContain('A [REDACTED]')
  expect(upload?.fileTexts?.[0]).not.toContain(WORD)
})
