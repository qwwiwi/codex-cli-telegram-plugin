// `bun --preload` for a test that runs a production script as a process: every request to Telegram is
// answered here and none leaves the machine. Configuration comes from FAKE_TELEGRAM_DIR:
//   sent     one JSON line per sendMessage/sendRichMessage payload (written here)
//   updates  JSON array of updates the next getUpdates returns once (written by the test)
// Start it with NO_NETWORK in the environment too: a request that got past this file then ends at a closed port.
import { appendFileSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { plugin } from 'bun'

const dir = process.env.FAKE_TELEGRAM_DIR
if (!dir) throw new Error('FAKE_TELEGRAM_DIR is not set')
let messageId = 100

async function answer(method: string, body: string): Promise<unknown> {
  if (method === 'getMe') return { id: Number(process.env.TELEGRAM_EXPECTED_BOT_ID), is_bot: true, first_name: 'Test', username: 'test_bot' }
  if (method === 'getWebhookInfo') return { url: '' }
  if (method === 'getUpdates') {
    const file = join(dir!, 'updates')
    if (existsSync(file)) {
      const updates: unknown = JSON.parse(readFileSync(file, 'utf8'))
      rmSync(file)
      return updates
    }
    await Bun.sleep(50)
    return []
  }
  if (!method.startsWith('send')) return true
  appendFileSync(join(dir!, 'sent'), JSON.stringify({ method, body }) + '\n')
  return { message_id: ++messageId, date: 1, chat: { id: Number(process.env.TELEGRAM_ALLOWED_CHAT_IDS), type: 'private' } }
}

const fake = async (input: unknown, init?: { body?: unknown }): Promise<Response> => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (url.hostname !== 'api.telegram.org') throw new Error('unexpected request in a test: ' + url.hostname)
  const body = init?.body
  const text = typeof body === 'string' ? body : body ? await new Response(body as BodyInit).text() : ''
  return Response.json({ ok: true, result: await answer(url.pathname.split('/').pop() ?? '', text) })
}
globalThis.fetch = Object.assign(fake, { preconnect: () => undefined }) as unknown as typeof fetch
// grammY takes its fetch from node-fetch, through this one file.
plugin({
  name: 'fake-telegram',
  setup(build) {
    build.onLoad({ filter: /\/grammy\/out\/shim\.node\.js$/ }, () => ({
      loader: 'object', exports: { AbortController: globalThis.AbortController, fetch: globalThis.fetch },
    }))
  },
})
