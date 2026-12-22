// `bun --preload` for a test that runs a production script as a process: every request to Telegram is
// answered here and none leaves the machine. Configuration comes from FAKE_TELEGRAM_DIR:
//   sent     one JSON line per sendMessage/sendRichMessage payload (written here)
//   updates  JSON array of updates the next getUpdates returns once (written by the test)
// Voice tests also use:
//   loore-answer  {status, body} the Loore transcription address answers with (written by the test)
//   loore         one JSON line per request it got: address, authorization header and form part names (written here)
//   loore-hold    when present, the answer waits until the test writes loore-release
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
  if (method === 'getFile') return { file_id: 'voice', file_unique_id: 'unique', file_size: 5, file_path: 'voice/file.oga' }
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

const fake = async (input: unknown, init?: { body?: unknown; headers?: unknown }): Promise<Response> => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (url.hostname === 'mcp.loore.ai') {
    const headers = new Headers(init?.headers as Record<string, string>)
    appendFileSync(join(dir!, 'loore'), JSON.stringify({
      url: url.href, authorization: headers.get('authorization'), fields: [...(init?.body as FormData).keys()],
    }) + '\n')
    while (existsSync(join(dir!, 'loore-hold')) && !existsSync(join(dir!, 'loore-release'))) await Bun.sleep(10)
    const reply = JSON.parse(readFileSync(join(dir!, 'loore-answer'), 'utf8')) as { status: number; body: unknown }
    return Response.json(reply.body, { status: reply.status })
  }
  if (url.hostname === 'api.telegram.org' && url.pathname.startsWith('/file/bot')) return new Response('voice')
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
