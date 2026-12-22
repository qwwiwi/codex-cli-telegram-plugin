// Voice transcription through Loore (recommended) or Groq: provider choice, the request each service gets,
// its errors, and the protection of the Loore key. No request leaves the machine: fetch is always injected.
import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { knownSecrets } from '../../../codex-hooks/src/secrets.js'
import { codexEnvironment, exactSecrets, updateEnvironment } from '../../src/codex/environment.js'
import { prepareMedia } from '../../src/codex/media.js'
import { AppConfigSchema, loadConfig, RuntimeEnvSchema } from '../../src/config.js'
import { createLogger } from '../../src/log.js'
import { buildSanitizedTmuxEnv, TmuxSessionPool } from '../../src/router/tmux-session-pool.js'
import { findSecretKinds, redactSecrets } from '../../src/safety/redact.js'
import { maybeTranscribeVoice, renderMediaDescriptor, type VoiceTranscriptionInput } from '../../src/telegram/media.js'

const LOORE_URL = 'https://mcp.loore.ai/v1/audio-transcribe'
const GROQ_URL = 'https://api.groq.com/openai/v1/audio/transcriptions'
const LOORE_KEY = 'loore_live_' + 'Aa1-Bb2_'.repeat(4)
const MGMT_KEY = 'loore_mgmt_' + 'Cc3-Dd4_'.repeat(4)
const GROQ_KEY = 'gsk_' + 'x'.repeat(44)
const originalFetch = globalThis.fetch
const dirs: string[] = []

afterEach(() => {
  globalThis.fetch = originalFetch
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type Call = { url: string; init: RequestInit }
type Reply = () => Response | Promise<Response>

const json = (status: number, body: unknown): Reply => () => Response.json(body, { status })
const success = json(200, { status: 'ok', result: { text: '  Привет из Loore \n' } })

function harness(reply: Reply | ((call: Call) => Promise<Response>) = success) {
  const calls: Call[] = []
  let downloads = 0
  const fetchImpl = Object.assign(async (url: unknown, init?: RequestInit) => {
    const call = { url: String(url), init: init ?? {} }
    calls.push(call)
    return reply(call)
  }, { preconnect: originalFetch.preconnect }) as typeof fetch
  const input: VoiceTranscriptionInput = {
    fileId: 'voice', size: 5, mime: 'audio/ogg', fetchImpl,
    downloadFile: async () => { downloads++; return { path: '/inbox/1-unique.oga', size: 5 } },
    readFile: async () => new Uint8Array([79, 103, 103, 83, 0]),
  }
  return { calls, input, downloads: () => downloads }
}

const config = (voice: Record<string, unknown> = {}) => AppConfigSchema.parse({ bot_id: 1, voice })
const form = (call: Call): FormData => call.init.body as FormData

// ── Provider choice ──────────────────────────────────────────────────

const both = { LOORE_API_KEY: LOORE_KEY, GROQ_API_KEY: GROQ_KEY }
const looreOnly = { LOORE_API_KEY: LOORE_KEY }
const groqOnly = { GROQ_API_KEY: GROQ_KEY }

test('the default voice provider is auto', () => {
  expect(config().voice.provider).toBe('auto')
})

test.each([
  ['auto', 'both keys', both, LOORE_URL],
  ['auto', 'the Loore key', looreOnly, LOORE_URL],
  ['auto', 'the Groq key', groqOnly, GROQ_URL],
  ['auto', 'an empty Loore key and the Groq key', { LOORE_API_KEY: '  ', GROQ_API_KEY: GROQ_KEY }, GROQ_URL],
  ['loore', 'both keys', both, LOORE_URL],
  ['groq', 'both keys', both, GROQ_URL],
] as const)('provider %s with %s calls only that service', async (provider, _keys, env, url) => {
  const h = harness(url === LOORE_URL ? success : () => new Response('Привет из Groq'))
  const result = await maybeTranscribeVoice(h.input, config({ provider }), env)
  expect(result.status).toBe('ok')
  expect(h.calls.map(call => call.url)).toEqual([url])
})

test.each([
  ['auto', 'no key', {}, 'missing_key'],
  ['loore', 'only the Groq key', groqOnly, 'missing_key'],
  ['groq', 'only the Loore key', looreOnly, 'missing_key'],
  ['none', 'both keys', both, 'skipped'],
] as const)('provider %s with %s sends nothing', async (provider, _keys, env, status) => {
  const h = harness()
  const result = await maybeTranscribeVoice(h.input, config({ provider }), env)
  expect(result.status).toBe(status)
  expect(h.calls).toEqual([])
  expect(h.downloads()).toBe(0)
})

test('a Loore failure is never retried and never falls back to Groq', async () => {
  const h = harness(json(503, {}))
  expect((await maybeTranscribeVoice(h.input, config(), both)).status).toBe('failed')
  expect(h.calls.map(call => call.url)).toEqual([LOORE_URL])
})

test('a Groq failure never falls back to Loore', async () => {
  const h = harness(() => new Response('down', { status: 500 }))
  expect((await maybeTranscribeVoice(h.input, config({ provider: 'groq' }), both)).status).toBe('failed')
  expect(h.calls.map(call => call.url)).toEqual([GROQ_URL])
})

// ── The Loore request ────────────────────────────────────────────────

test('Loore gets a POST with a bearer key and the file, model and language parts only', async () => {
  const h = harness()
  await maybeTranscribeVoice(h.input, config(), looreOnly)
  const [call] = h.calls
  expect(call!.url).toBe(LOORE_URL)
  expect(call!.init.method).toBe('POST')
  expect(call!.init.headers).toEqual({ Authorization: `Bearer ${LOORE_KEY}` })
  // A redirect would take the audio to an address the user did not choose.
  expect(call!.init.redirect).toBe('error')
  expect(call!.init.signal).toBeInstanceOf(AbortSignal)
  expect([...form(call!).keys()]).toEqual(['file', 'model', 'language'])
  expect(form(call!).get('model')).toBe('fast')
  expect(form(call!).get('language')).toBe('ru')
  const file = form(call!).get('file') as File
  expect(file.name).toBe('1-unique.ogg')
  expect(file.size).toBe(5)
})

test.each(['', 'rus', 'auto', 'r1'])('Loore gets no language field for %p', async language => {
  const h = harness()
  await maybeTranscribeVoice(h.input, config({ language }), looreOnly)
  expect([...form(h.calls[0]!).keys()]).toEqual(['file', 'model'])
})

test.each([
  ['whisper-large-v3-turbo', 'fast'], ['whisper-large-v3', 'accurate'], ['fast', 'fast'], ['accurate', 'accurate'],
])('voice.model %s is sent to Loore as %s', async (model, sent) => {
  const h = harness()
  await maybeTranscribeVoice(h.input, config({ model }), looreOnly)
  expect(form(h.calls[0]!).get('model')).toBe(sent)
})

test.each(['distil-whisper-large-v3-en', 'constructor'])('unknown voice.model %s for Loore is an error without a request', async model => {
  const h = harness()
  const result = await maybeTranscribeVoice(h.input, config({ model }), looreOnly)
  expect(result.status).toBe('failed')
  // The configured value is not echoed: the reason reaches the agent, and the value could be a misplaced key.
  expect(`${result.reason} ${result.errorMessage}`).not.toContain(model)
  for (const accepted of ['fast', 'accurate', 'whisper-large-v3-turbo', 'whisper-large-v3']) {
    expect(result.reason).toContain(accepted)
  }
  expect(h.calls).toEqual([])
  expect(h.downloads()).toBe(0)
})

test('a management key is refused with a clear reason and no network call', async () => {
  const h = harness()
  const result = await maybeTranscribeVoice(h.input, config(), { LOORE_API_KEY: MGMT_KEY, GROQ_API_KEY: GROQ_KEY })
  expect(result.status).toBe('failed')
  expect(result.reason).toContain('loore_mgmt_')
  expect(result.reason).toContain('Ключ агента')
  expect(JSON.stringify(result)).not.toContain(MGMT_KEY)
  expect(h.calls).toEqual([])
  expect(h.downloads()).toBe(0)
})

test.each([
  ['reported by Telegram', { size: 25 * 1024 * 1024 + 1 }],
  ['found after the download', { downloadFile: async () => ({ path: '/inbox/a.oga', size: 25 * 1024 * 1024 + 1 }) }],
])('audio over 25 MB (%s) is not sent to Loore', async (_when, overrides) => {
  const h = harness()
  const result = await maybeTranscribeVoice({ ...h.input, ...overrides }, config(), looreOnly)
  expect(result.status).toBe('skipped')
  expect(result.reason).toContain('25 МБ')
  expect(h.calls).toEqual([])
})

// ── Loore answers ────────────────────────────────────────────────────

test('200 returns the trimmed transcript', async () => {
  const h = harness()
  expect(await maybeTranscribeVoice(h.input, config(), looreOnly)).toEqual({ status: 'ok', transcript: 'Привет из Loore' })
})

test('200 with an empty text is an empty transcript', async () => {
  const h = harness(json(200, { status: 'ok', result: { text: ' ' } }))
  expect(await maybeTranscribeVoice(h.input, config(), looreOnly)).toEqual({ status: 'ok', transcript: '' })
})

test.each([
  [200, { status: 'ok', result: {} }],
  [200, { status: 'error' }],
  [200, 'plain text, not JSON'],
])('a %d answer without a transcript is a failure: %j', async (status, body) => {
  const h = harness(() => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }))
  const result = await maybeTranscribeVoice(h.input, config(), looreOnly)
  expect(result.status).toBe('failed')
  expect(result.transcript).toBeUndefined()
  expect(result.reason).toContain('Loore')
})

test.each([
  [200, { status: 'error', error: { code: 'no_speech' } }],
  [400, { code: 'no_speech' }],
  [422, { error: 'no_speech' }],
  [422, { detail: { error_code: 'no_speech' } }],
  [400, { status: 'error', result: { error: { code: 'no_speech', message: 'silence' } } }],
  [422, { status: 'error', error: 'validation', issues: [{ code: 'no_speech' }] }],
  [422, { status: 'error', error: 'validation', details: 'no_speech' }],
  [422, { status: 'error', error: 'validation', details: ['no_speech'] }],
])('no_speech (HTTP %d, %j) is an empty transcript, not a failure', async (status, body) => {
  const h = harness(json(status, body))
  expect(await maybeTranscribeVoice(h.input, config(), looreOnly)).toEqual({ status: 'ok', transcript: '' })
})

test('the words no_speech inside a message do not make an error silent audio', async () => {
  const h = harness(json(500, { error: { code: 'internal', message: 'no_speech' } }))
  expect((await maybeTranscribeVoice(h.input, config(), looreOnly)).status).toBe('failed')
})

test.each([
  [401, {}, /401.*отозван/s],
  [402, {}, /402.*Пополни баланс в Loore/s],
  [403, {}, /403.*нет права/s],
  [413, {}, /413.*большой/s],
  [428, {}, /428.*не подтверждает.*не списаны/s],
  [429, {}, /429.*позже/s],
  [500, {}, /500.*недоступен/s],
  [503, {}, /503.*недоступен/s],
  [418, {}, /418/],
  [200, { status: 'needs_user_confirmation', error: { code: 'needs_user_confirmation' } }, /428.*не подтверждает/s],
])('HTTP %d is a failure with a readable reason, one request, no key anywhere', async (status, body, reason) => {
  // The service echoes the Authorization header back, as a misconfigured proxy can.
  const h = harness(json(status, { ...body, echo: `Bearer ${LOORE_KEY}` }))
  const result = await maybeTranscribeVoice(h.input, config(), looreOnly)
  expect(result.status).toBe('failed')
  expect(result.reason).toMatch(reason)
  // The body never reaches the log: only the status and a machine error code.
  expect(result.errorMessage).toBe(status === 200 ? 'loore HTTP 200 needs_user_confirmation' : `loore HTTP ${status}`)
  expect(JSON.stringify(result)).not.toContain(LOORE_KEY.slice('loore_live_'.length))
  expect(h.calls).toHaveLength(1)
})

// A key that comes back escaped or split passes exact-match redaction, so no part of the body is logged.
const tail = LOORE_KEY.slice('loore_live_'.length)
const escaped = [...LOORE_KEY].map(char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')).join('')

test.each([
  [401, '{"status":"error","error":"unauthorized"}', 'loore HTTP 401 unauthorized'],
  [402, '{"error":{"code":"payment_required","message":"pay"}}', 'loore HTTP 402 payment_required'],
  [403, '{"error_code":"forbidden"}', 'loore HTTP 403 forbidden'],
  [422, '{"reason":"rate_limited"}', 'loore HTTP 422 rate_limited'],
  [500, `{"message":"${escaped}"}`, 'loore HTTP 500'],
  [500, `{"error":"${escaped}"}`, 'loore HTTP 500'],
  [500, `{"a":"loore_live_","b":"${tail}"}`, 'loore HTTP 500'],
  [500, `${LOORE_KEY.slice(0, 20)} ${LOORE_KEY.slice(20)}`, 'loore HTTP 500'],
  [400, '{"code":"loore_live_"}', 'loore HTTP 400'],
  [400, `{"code":"${'a'.repeat(41)}"}`, 'loore HTTP 400'],
  [400, '{"error":"Bad thing happened"}', 'loore HTTP 400'],
  [400, '{"message":"unauthorized","detail":"private words"}', 'loore HTTP 400'],
  [200, '{"status":"error","error":"Private words"}', 'loore HTTP 200'],
])('a failed Loore answer (%d %s) is logged as %s', async (status, body, logged) => {
  const h = harness(() => new Response(body, { status }))
  const result = await maybeTranscribeVoice(h.input, config(), looreOnly)
  expect(result.status).toBe('failed')
  expect(result.errorMessage).toBe(logged)
})

test('a network error carrying the key is redacted', async () => {
  const h = harness(async () => { throw new Error(`socket closed after Bearer ${LOORE_KEY}`) })
  const result = await maybeTranscribeVoice(h.input, config(), looreOnly)
  expect(result.status).toBe('failed')
  expect(result.reason).toContain('Loore')
  expect(JSON.stringify(result)).not.toContain(LOORE_KEY)
})

test('a failed download carrying the key is redacted', async () => {
  const h = harness()
  const result = await maybeTranscribeVoice(
    { ...h.input, downloadFile: async () => { throw new Error('disk ' + LOORE_KEY) } }, config(), looreOnly)
  expect(result.status).toBe('failed')
  expect(JSON.stringify(result)).not.toContain(LOORE_KEY)
})

// A Telegram file link carries the bot token, and a download error can quote the link.
const FILE_URL = 'https://api.telegram.org/file/bot123456:SECRET-bot-token/voice/file.oga'
const broken = async (): Promise<never> => { throw new Error('Unable to connect: ' + FILE_URL) }

test.each([['download', { downloadFile: broken }], ['read', { readFile: broken }]])(
  'a failed %s on the Loore path gives a fixed reason and no exception text', async (_step, overrides) => {
    const h = harness()
    const result = await maybeTranscribeVoice({ ...h.input, ...overrides }, config(), looreOnly)
    expect(result).toEqual({
      status: 'failed',
      errorMessage: 'loore: the voice file could not be downloaded or read',
      reason: 'Не удалось скачать голосовое из Telegram или прочитать файл. Бот может скачать не больше 20 МБ. ' +
        'Отправь голосовое ещё раз или покороче.',
    })
    expect(h.calls).toEqual([])
  })

test('a failed download on the Groq path keeps its diagnostic', async () => {
  const h = harness()
  const result = await maybeTranscribeVoice(
    { ...h.input, downloadFile: async () => { throw new Error('gone ' + GROQ_KEY) } }, config(), groqOnly)
  expect(result).toEqual({ status: 'failed', errorMessage: 'gone [REDACTED]' })
})

test('a Loore request that never answers times out once', async () => {
  const h = harness(call => new Promise<Response>((_resolve, reject) => {
    call.init.signal!.addEventListener('abort', () => reject(call.init.signal!.reason))
  }))
  const result = await maybeTranscribeVoice({ ...h.input, timeoutMs: 20 }, config(), looreOnly)
  expect(result.status).toBe('failed')
  expect(result.reason).toContain('не ответил')
  expect(h.calls).toHaveLength(1)
})

// ── Groq stays as it was ─────────────────────────────────────────────

test('an existing Groq setup sends the same request as before', async () => {
  const h = harness(() => new Response(' Привет \n'))
  // A config.json written before Loore: provider groq and the long model name.
  const old = config({ provider: 'groq', language: 'ru', model: 'whisper-large-v3-turbo' })
  expect(await maybeTranscribeVoice(h.input, old, groqOnly)).toEqual({ status: 'ok', transcript: 'Привет' })
  const [call] = h.calls
  expect(call!.url).toBe(GROQ_URL)
  expect(call!.init.headers).toEqual({ Authorization: `Bearer ${GROQ_KEY}` })
  expect([...form(call!).entries()].filter(([name]) => name !== 'file')).toEqual(
    [['model', 'whisper-large-v3-turbo'], ['language', 'ru'], ['response_format', 'text']])
  expect((form(call!).get('file') as File).name).toBe('1-unique.ogg')
})

test('a Groq error keeps its diagnostic and gains no reason', async () => {
  const h = harness(() => new Response('bad ' + GROQ_KEY, { status: 401 }))
  expect(await maybeTranscribeVoice(h.input, config(), groqOnly))
    .toEqual({ status: 'failed', errorMessage: 'groq HTTP 401: bad [REDACTED]' })
})

// ── What the agent sees ──────────────────────────────────────────────

function mediaDeps(env: { LOORE_API_KEY?: string; GROQ_API_KEY?: string }) {
  const dir = mkdtempSync(join(tmpdir(), 'krot-voice-test-'))
  dirs.push(dir)
  const path = join(dir, 'voice.oga')
  writeFileSync(path, 'voice')
  return {
    botApi: { api: { getFile: async () => ({}) } }, botToken: 'test-token', inboxDir: dir,
    config: config(), env, downloadFile: async () => ({ path, size: 5 }), log: createLogger('test'),
  }
}
const voiceMessage = { voice: { file_id: 'file', file_unique_id: 'unique', duration: 2, file_size: 5 } }

test('the agent gets the Loore transcript as the owner words', async () => {
  globalThis.fetch = Object.assign(async () => Response.json({ status: 'ok', result: { text: 'Прочитай проект' } }),
    { preconnect: originalFetch.preconnect }) as typeof fetch
  expect(await prepareMedia(voiceMessage, mediaDeps(looreOnly)))
    .toEqual({ kind: 'input', text: 'Прочитай проект', images: [], ownerTranscript: 'Прочитай проект' })
})

test('the agent gets the reason with the same status value when Loore fails', async () => {
  globalThis.fetch = Object.assign(async () => Response.json({ echo: LOORE_KEY }, { status: 402 }),
    { preconnect: originalFetch.preconnect }) as typeof fetch
  const result = await prepareMedia(voiceMessage, mediaDeps(looreOnly))
  expect(result.text).toContain('Причина: ')
  expect(result.text).toContain('Пополни баланс в Loore')
  expect(result.text).toContain('"transcriptionStatus":"failed"')
  expect(result.text).not.toContain(LOORE_KEY)
})

test('the media tag carries the reason next to the unchanged status', () => {
  expect(renderMediaDescriptor({ kind: 'voice', fileId: 'f', transcriptionStatus: 'failed', transcriptionReason: 'Нет монет' }))
    .toBe('<media kind="voice" file_id="f" transcription_status="failed" transcription_reason="Нет монет" />')
})

// ── The Loore key is protected everywhere the Groq key is ────────────

test('the env schema and config loading accept LOORE_API_KEY', () => {
  expect(RuntimeEnvSchema.shape).toHaveProperty('LOORE_API_KEY')
  const dir = mkdtempSync(join(tmpdir(), 'krot-voice-config-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ bot_id: 1, voice: { provider: 'loore' } }))
  expect(loadConfig({ TELEGRAM_BOT_TOKEN: 't', TELEGRAM_STATE_DIR: dir, LOORE_API_KEY: LOORE_KEY }).voice.provider).toBe('loore')
})

test('Codex and the updater children do not receive the Loore key', () => {
  expect(codexEnvironment.test('LOORE_API_KEY')).toBe(false)
  expect(updateEnvironment.test('LOORE_API_KEY')).toBe(false)
})

test('the exact Loore key value is in the redaction list, whatever its shape', () => {
  expect(exactSecrets({ LOORE_API_KEY: 'opaque-value' })).toEqual(['opaque-value'])
})

test.each([LOORE_KEY, MGMT_KEY, 'loore_live_abc123', 'loore_mgmt_' + 'z'.repeat(80)])('the whole key %s is masked by its shape', key => {
  expect(redactSecrets(`ключ ${key} конец`)).toBe('ключ [REDACTED] конец')
  expect(redactSecrets(`LOORE_API_KEY=${key}`)).toBe('LOORE_API_KEY=[REDACTED]')
  expect(findSecretKinds(key)).toContain('loore')
})

test('a bare prefix in an explanation is not masked', () => {
  const text = 'Ключи начинаются с loore_live_, главные — с loore_mgmt_.'
  expect(redactSecrets(text)).toBe(text)
})

test('the logger never writes a Loore key', () => {
  let written = ''
  const original = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: string) => { written += chunk; return true }) as typeof process.stderr.write
  try {
    createLogger('test').error('failed ' + LOORE_KEY, { error: MGMT_KEY })
  } finally {
    process.stderr.write = original
  }
  expect(written).toContain('[REDACTED]')
  expect(written).not.toContain('Aa1-')
  expect(written).not.toContain('Cc3-')
})

test('the Codex hooks pack knows the Loore key as a secret', () => {
  expect(knownSecrets({ LOORE_API_KEY: 'opaque-loore-value' }, [])).toEqual(['opaque-loore-value'])
})

test('a tmux chat session does not inherit the Loore key and the pool warns about it', () => {
  expect(buildSanitizedTmuxEnv({ LOORE_API_KEY: LOORE_KEY }))
    .toEqual({ childEnv: {}, forbiddenSeen: ['LOORE_API_KEY'] })
  const dir = mkdtempSync(join(tmpdir(), 'krot-voice-pool-'))
  dirs.push(dir)
  const warned: unknown[] = []
  const before = process.env.LOORE_API_KEY
  process.env.LOORE_API_KEY = LOORE_KEY
  try {
    new TmuxSessionPool({ policy: { chats: {} } as never, stateDir: dir, workspaceDir: dir,
      logger: { info: () => {}, error: () => {}, warn: (_message, context) => { warned.push(context) } } })
  } finally {
    if (before === undefined) delete process.env.LOORE_API_KEY
    else process.env.LOORE_API_KEY = before
  }
  expect(warned).toContainEqual(expect.objectContaining({ var: 'LOORE_API_KEY' }))
  expect(JSON.stringify(warned)).not.toContain(LOORE_KEY)
})

test('the installer scripts drop both voice keys from their own environment', () => {
  const common = resolve(import.meta.dir, '../../scripts/setup-common.sh')
  const run = Bun.spawnSync(['bash', '-c',
    'source "$1"; setup_clear_bridge_env; printf "%s|%s" "${LOORE_API_KEY-unset}" "${GROQ_API_KEY-unset}"', 'bash', common],
    { env: { PATH: '/usr/bin:/bin', LOORE_API_KEY: LOORE_KEY, GROQ_API_KEY: GROQ_KEY } })
  expect(run.stdout.toString()).toBe('unset|unset')
})
