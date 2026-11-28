// v0.6.2 fix loop 2: the seam context of a tool reply is the text Telegram received, and an outbox item withheld
// while one of its pieces is on the wire does not complete its Brain exchange.
import { afterEach, expect, test } from 'bun:test'

import { sendTextReply, type SendMessageOpts, type TelegramApi } from '../../src/channel/tools.js'
import { createTelegramStack } from '../../src/codex/telegram-stack.js'
import { createLogger } from '../../src/log.js'
import { FAKE_TOKEN, fakeBotApi, type FakeBotApi } from './fake-bot-api.js'

const apis: FakeBotApi[] = []
afterEach(() => {
  for (const api of apis.splice(0)) api.stop()
})

// ─── 1. the seam context is the delivered text ──────────────────────────────

test('[1] after a wire-masked retry of piece N, piece N+1 is seam-checked against what Telegram received', async () => {
  const secrets: string[] = []
  const api = fakeBotApi()
  apis.push(api)
  const telegram = createTelegramStack({ bot: api.bot, token: FAKE_TOKEN, log: createLogger('mask-fix4-test'),
    secrets, deadLetter: () => undefined })
  const raw = telegram.safeTelegram
  const contexts: (string | undefined)[] = []
  let calls = 0
  const flooding: TelegramApi = { ...raw, async sendMessage(chat: string, text: string, opts: SendMessageOpts) {
    calls += 1
    if (calls === 1) {
      // Piece 0 is refused with a short ban; `Kot7` is registered while it waits, so the retry is masked.
      api.answerNext('sendMessage', { ok: false, error_code: 429, description: 'Too Many Requests: retry after 1',
        parameters: { retry_after: 1 } })
      const sending = raw.sendMessage(chat, text, opts)
      while (api.calls.filter(call => call.method === 'sendMessage').length < 1) await Bun.sleep(5)
      secrets.push('Kot7')
      return sending
    }
    // Piece 1: its leading word and a word made of the delivered suffix plus that word's marker are registered.
    secrets.push('Zed9', ']abc[')
    contexts.push(opts.sentBefore)
    return raw.sendMessage(chat, text, opts)
  } }
  const text = 'x '.repeat(1996) + 'AKot7abc' + 'Zed9 tail'
  await sendTextReply(flooding, '42', text, 'text', { secrets }, [])
  const texts = api.calls.filter(call => call.method === 'sendMessage').map(call => String(call.payload.text))
  // Attempt 0 refused, attempt 1 delivered piece 0, attempt 2 delivered piece 1.
  expect(texts).toHaveLength(3)
  expect(texts[0]!.endsWith('AKot7abc')).toBe(true)
  expect(texts[1]!.endsWith('A[REDACTED]abc')).toBe(true)
  const delivered = texts[1]! + texts[2]!
  for (const word of secrets) expect(delivered).not.toContain(word)
  expect(contexts).toEqual([texts[1]])
})
