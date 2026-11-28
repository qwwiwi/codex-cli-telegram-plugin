// v0.6.2 fix loop 1: a rescrub while an outbox piece is on the wire, the seam of a tool reply on a 429 retry, and a
// queued item whose text cannot be masked.
import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'

import { sendTextReply, type TelegramApi } from '../../src/channel/tools.js'
import { createTelegramStack } from '../../src/codex/telegram-stack.js'
import { createLogger } from '../../src/log.js'
import { Outbox, type OutboxSendFn } from '../../src/safety/outbox.js'
import { FAKE_TOKEN, fakeBotApi, type FakeBotApi } from './fake-bot-api.js'

const dirs: string[] = []
const apis: FakeBotApi[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  for (const api of apis.splice(0)) api.stop()
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'krot-fix3-'))
  dirs.push(dir)
  return dir
}

function capturedLog(): { log: ReturnType<typeof createLogger>; lines: string[] } {
  const lines: string[] = []
  const stream = new Writable({ write(chunk, _encoding, done) { lines.push(String(chunk)); done() } })
  return { log: createLogger('mask-fix3-test', { stream }), lines }
}

function queueFile(dir: string): string {
  return readFileSync(join(dir, 'outbox.json'), 'utf8')
}

// ─── 1. rescrub while a piece is on the wire ────────────────────────────────

// A two-piece reply whose first piece holds `word`; `word` is registered and the queue rescrubbed while piece 0 is
// on the wire. Returns the texts each send carried.
async function rescrubMidFlight(text: string, word: string, flood: boolean): Promise<{ wire: string[]; outbox: Outbox }> {
  const secrets: string[] = []
  const wire: string[] = []
  let outbox: Outbox | undefined
  const sendFn: OutboxSendFn = async (_chat, piece) => {
    wire.push(piece)
    if (wire.length === 1) {
      secrets.push(word)
      outbox?.rescrub()
      if (flood) throw Object.assign(new Error('Too Many Requests: retry after 1'), { error_code: 429, parameters: { retry_after: 1 } })
    }
    return { message_id: wire.length }
  }
  outbox = new Outbox({ stateDir: tempDir(), log: capturedLog().log, now: () => 0, secrets, sendFn })
  outbox.enqueue('1', text, { ownerReply: true }, 0)
  await outbox.flushDue(1_000)
  if (flood) await outbox.flushDue(10_000)
  return { wire, outbox }
}

function tokens(count: number): string {
  let out = ''
  for (let index = 0; index < count; index++) out += ' a' + String(index).padStart(4, '0')
  return out
}

const markerCases: readonly (readonly [name: string, word: string])[] = [
  ['a shorter marker', 'луна-река-звезда-ветер-лес'],
  ['a longer marker', 'Kot7'],
]
for (const [name, word] of markerCases) {
  test(`[1] a rescrub while piece 0 is on the wire (${name}) neither loses nor repeats the text after it`, async () => {
    const text = word + tokens(1200)
    const { wire, outbox } = await rescrubMidFlight(text, word, false)
    expect(wire.length).toBeGreaterThanOrEqual(2)
    // Piece 0 went as it was; everything after it follows exactly once.
    expect(wire[0]!.startsWith(word)).toBe(true)
    expect(wire.slice(1).join('')).toBe(text.slice(wire[0]!.length))
    expect(outbox.size()).toBe(0)
  })
}

test('[1] mapped cuts [4000,4010] -> [4000,4004]: the tail after the in-flight piece still goes whole', async () => {
  const word = 'abcdefghijklmnop'
  const text = word + 'x '.repeat(1992) + 'ABCDEFtail'
  const { wire, outbox } = await rescrubMidFlight(text, word, false)
  expect(wire).toHaveLength(2)
  expect(wire[0]).toBe(text.slice(0, 4000))
  expect(wire[1]).toBe('ABCDEFtail')
  expect(outbox.size()).toBe(0)
})

test('[1] a 429 on the in-flight piece leaves it unacknowledged: it goes again masked, the rest follows once', async () => {
  const word = 'abcdefghijklmnop'
  const text = word + 'x '.repeat(1992) + 'ABCDEFtail'
  const { wire, outbox } = await rescrubMidFlight(text, word, true)
  const resent = wire.slice(1)
  expect(resent.join('')).toBe('[REDACTED]' + text.slice(word.length))
  for (const piece of resent) expect(piece).not.toContain(word)
  expect(outbox.size()).toBe(0)
})

// ─── 2. the seam of a tool reply on a 429 retry ─────────────────────────────

test('[2] a word registered during the 429 backoff of piece 1 never spans the seam of the delivered messages', async () => {
  const secrets: string[] = []
  const api = fakeBotApi()
  apis.push(api)
  const { log } = capturedLog()
  const telegram = createTelegramStack({ bot: api.bot, token: FAKE_TOKEN, log, secrets, deadLetter: () => undefined })
  const raw = telegram.safeTelegram
  let first = true
  const flooding: TelegramApi = { ...raw, async sendMessage(chat, text, opts) {
    if (first) {
      first = false
      const sent = await raw.sendMessage(chat, text, opts)
      // The next request (piece 1) is refused with a short ban; the words are registered while it waits.
      api.answerNext('sendMessage', { ok: false, error_code: 429, description: 'Too Many Requests: retry after 1',
        parameters: { retry_after: 1 } })
      return sent
    }
    const sending = raw.sendMessage(chat, text, opts)
    while (api.calls.filter(call => call.method === 'sendMessage').length < 2) await Bun.sleep(5)
    secrets.push('MASKME]', 'MASKME[')
    return sending
  } }
  await sendTextReply(flooding, '42', 'x '.repeat(1997) + 'MASKME] tail', 'text', { secrets }, [])
  const texts = api.calls.filter(call => call.method === 'sendMessage').map(call => String(call.payload.text))
  expect(texts).toHaveLength(3)
  expect(texts[0]!.endsWith('MASKME')).toBe(true)
  const delivered = texts[0]! + texts[2]!
  for (const word of secrets) expect(delivered).not.toContain(word)
  expect(texts[2]!.endsWith('[REDACTED] tail')).toBe(true)
})

// ─── 3. a queued item whose text cannot be masked ───────────────────────────

const LITERAL = '[REDACTED]'

function unmaskableQueue(sendFn: OutboxSendFn): { outbox: Outbox; secrets: string[]; dir: string; lines: string[] } {
  const dir = tempDir()
  const secrets: string[] = []
  const { log, lines } = capturedLog()
  const outbox = new Outbox({ stateDir: dir, log, now: () => 0, secrets, sendFn })
  outbox.enqueue('1', `ответ ${LITERAL} тут`, { ownerReply: true }, 0)
  outbox.enqueue('2', 'другой чат', { ownerReply: true }, 0)
  expect(queueFile(dir)).toContain(LITERAL)
  // The marker literal itself is registered: no masking can hide it.
  secrets.push(LITERAL)
  return { outbox, secrets, dir, lines }
}

test('[3] rescrub withholds an item that cannot be masked and saves the rest without the listed text', () => {
  const { outbox, dir, lines } = unmaskableQueue(async () => ({ message_id: 1 }))
  outbox.rescrub()
  expect(queueFile(dir)).not.toContain(LITERAL)
  expect(outbox.snapshot().map(item => item.plan.text)).toEqual(['', 'другой чат'])
  expect(lines.some(line => line.includes('withheld'))).toBe(true)
  expect(lines.join('')).not.toContain(LITERAL)
})

test('[3] flushDue withholds an item that cannot be masked and keeps the other chats flowing', async () => {
  const wire: { chat: string; text: string }[] = []
  const { outbox, dir, lines } = unmaskableQueue(async (chat, text) => {
    wire.push({ chat, text })
    return { message_id: wire.length }
  })
  await outbox.flushDue(1_000)
  expect(wire).toEqual([{ chat: '2', text: 'другой чат' }])
  expect(queueFile(dir)).not.toContain(LITERAL)
  expect(outbox.size()).toBe(0)
  expect(lines.join('')).not.toContain(LITERAL)
})
