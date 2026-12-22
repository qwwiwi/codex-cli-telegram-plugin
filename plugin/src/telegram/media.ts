// Media descriptor rendering and voice transcription.
//
// Ports the BEHAVIOR of gateway.py:863-931 (download_telegram_file +
// transcribe_audio) and gateway.py:2117-2171 (auto-transcribe voice in
// groups) for the inbound-prompt path. Each inbound media message produces
// one MediaDescriptor that the prompt builder renders as a single
// `<media kind="..." ... />` tag concatenated above the user's text.
//
// Why a tag, not free-form prose: Claude needs to distinguish operator-typed
// caption ("trusted") from attachment metadata ("structured fact"). A tag is
// trivially parseable and never confused with a sentence the user actually
// typed.
//
// Voice transcription is OPTIONAL: a missing LOORE_API_KEY / GROQ_API_KEY does NOT crash the
// handler — we emit a `transcription_status="missing_key"` descriptor and
// let Claude decide whether to ask the user to enable it.

import { z } from 'zod'
import { escapeHtmlAttr } from '../format/html.js'
import type { AppConfig } from '../config.js'

// ─────────────────────────────────────────────────────────────────────
// MediaDescriptor — discriminated union over the eight media kinds the
// inbound Telegram handlers recognize. Fields stay minimal: anything that
// requires a download (full file content) goes through the
// download_attachment tool on Claude's request — the descriptor is just
// the metadata the agent needs to decide whether to download.
// ─────────────────────────────────────────────────────────────────────

export type MediaDescriptor =
  | {
      kind: 'photo'
      fileId: string
      uniqueId?: string
      localPath?: string
      width?: number
      height?: number
      size?: number
    }
  | {
      kind: 'document'
      fileId: string
      name?: string
      mime?: string
      size?: number
      // Set only on the eager path. A session without MCP tools (multichat
      // panel) can open the document ONLY through this path (2026-11-17).
      localPath?: string
    }
  | {
      kind: 'voice'
      fileId: string
      mime?: string
      size?: number
      durationSec?: number
      transcript?: string
      transcriptionStatus: 'ok' | 'missing_key' | 'failed' | 'skipped'
      // Why there is no transcript, in words the agent can pass on to the user.
      transcriptionReason?: string
    }
  | {
      kind: 'audio'
      fileId: string
      name?: string
      title?: string
      performer?: string
      mime?: string
      size?: number
      durationSec?: number
    }
  | {
      kind: 'video'
      fileId: string
      name?: string
      mime?: string
      size?: number
      durationSec?: number
      width?: number
      height?: number
    }
  | {
      kind: 'video_note'
      fileId: string
      size?: number
      durationSec?: number
    }
  | {
      // Animation (GIF / silent looping MP4). Telegram sets this field AND,
      // for backward compatibility, the `document` field on the same message
      // (Bot API «Message.animation»). We surface it as its own kind so the
      // agent sees "GIF" rather than a generic document. Fields mirror
      // `video` — an animation is a soundless short video from the API's
      // point of view.
      kind: 'animation'
      fileId: string
      name?: string
      mime?: string
      size?: number
      durationSec?: number
      width?: number
      height?: number
    }
  | {
      kind: 'sticker'
      fileId: string
      emoji?: string
      setName?: string
      size?: number
    }

// ─────────────────────────────────────────────────────────────────────
// Filename sanitation — same character class as gateway.py:896-898
// (server.ts:safeName equivalent in this codebase). We strip the
// characters that break HTML attribute parsing or could be mistaken for
// shell metacharacters by downstream tooling.
//
// We do NOT replace path separators — `name` is metadata only, never
// concatenated into a filesystem path here (downloads use uuid-derived
// names via downloadFile / downloadPhotoToInbox).
// ─────────────────────────────────────────────────────────────────────

const UNSAFE_NAME_CHARS = /[<>[\]\r\n;]/g

export function safeMediaName(s: string | undefined): string | undefined {
  if (s === undefined || s === null) return undefined
  if (s === '') return undefined
  return s.replace(UNSAFE_NAME_CHARS, '_')
}

// ─────────────────────────────────────────────────────────────────────
// renderMediaDescriptor — emits a single self-closing XML-ish tag with
// HTML-attribute-escaped values. Numbers are stringified; undefined
// attributes are omitted (so the rendered tag is deterministic for a
// given input shape and tests can grep for exact substrings).
//
// The tag name is always `media`; the `kind` attribute discriminates.
// Why `media` and not `attachment`: keeps it short and distinct from
// gateway.py's `[attached file X]` plain-text prefix that we are
// deliberately replacing.
// ─────────────────────────────────────────────────────────────────────

function attr(name: string, value: string | number | undefined): string {
  if (value === undefined) return ''
  if (typeof value === 'string' && value.length === 0) return ''
  const str = typeof value === 'number' ? String(value) : value
  return ` ${name}="${escapeHtmlAttr(str)}"`
}

// A voice transcript can carry newlines/tabs. Collapse every run of control
// whitespace to a single space so the rendered <media …/> descriptor stays on
// one physical line: it keeps the tag compact and upholds the single-line
// invariant the routed prompt relies on. (The paste itself is bracketed via
// load-buffer/paste-buffer, so this is not needed to prevent tag corruption —
// it's for a clean, greppable one-line descriptor.) Content is preserved:
// whitespace runs become one space, no characters are dropped.
function singleLine(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  return value.replace(/[\r\n\t\f\v]+/g, ' ')
}

export function renderMediaDescriptor(media: MediaDescriptor): string {
  const parts: string[] = [`<media kind="${media.kind}"`]
  parts.push(attr('file_id', media.fileId))

  switch (media.kind) {
    case 'photo': {
      parts.push(attr('unique_id', media.uniqueId))
      parts.push(attr('width', media.width))
      parts.push(attr('height', media.height))
      parts.push(attr('size', media.size))
      parts.push(attr('local_path', media.localPath))
      break
    }
    case 'document': {
      parts.push(attr('name', safeMediaName(media.name)))
      parts.push(attr('mime', media.mime))
      parts.push(attr('size', media.size))
      parts.push(attr('local_path', media.localPath))
      break
    }
    case 'voice': {
      parts.push(attr('mime', media.mime))
      parts.push(attr('size', media.size))
      parts.push(attr('duration_sec', media.durationSec))
      // Transcript is potentially long — escapeHtmlAttr handles quotes/<>.
      // Status is always emitted so Claude can act on missing_key / failed
      // without inferring it from the absence of `transcript`.
      parts.push(attr('transcript', singleLine(media.transcript)))
      parts.push(attr('transcription_status', media.transcriptionStatus))
      parts.push(attr('transcription_reason', media.transcriptionReason))
      break
    }
    case 'audio': {
      parts.push(attr('name', safeMediaName(media.name)))
      parts.push(attr('title', safeMediaName(media.title)))
      parts.push(attr('performer', safeMediaName(media.performer)))
      parts.push(attr('mime', media.mime))
      parts.push(attr('size', media.size))
      parts.push(attr('duration_sec', media.durationSec))
      break
    }
    case 'video': {
      parts.push(attr('name', safeMediaName(media.name)))
      parts.push(attr('mime', media.mime))
      parts.push(attr('size', media.size))
      parts.push(attr('duration_sec', media.durationSec))
      parts.push(attr('width', media.width))
      parts.push(attr('height', media.height))
      break
    }
    case 'video_note': {
      parts.push(attr('size', media.size))
      parts.push(attr('duration_sec', media.durationSec))
      break
    }
    case 'animation': {
      // Same attribute set/order as `video` — animations carry the same
      // shape (name/mime/size/duration/width/height) in the Bot API.
      parts.push(attr('name', safeMediaName(media.name)))
      parts.push(attr('mime', media.mime))
      parts.push(attr('size', media.size))
      parts.push(attr('duration_sec', media.durationSec))
      parts.push(attr('width', media.width))
      parts.push(attr('height', media.height))
      break
    }
    case 'sticker': {
      parts.push(attr('emoji', media.emoji))
      parts.push(attr('set_name', safeMediaName(media.setName)))
      parts.push(attr('size', media.size))
      break
    }
  }

  parts.push(' />')
  return parts.join('')
}

// ─────────────────────────────────────────────────────────────────────
// Voice transcription: Whisper through Loore (recommended) or Groq.
//
// Ports gateway.py:904-931. Key differences from the Python version:
//   - We never write API key into log or error message (gateway.py:927
//     truncates response body which could include the key on certain
//     misroutes — we mask it explicitly).
//   - 25MB hard cap before we even download (the documented limit of both
//     services; downloading a 100MB file to discover it cannot be
//     transcribed wastes bandwidth and disk on the bot host).
//   - Returns a discriminated result, never `null` — the descriptor
//     ALWAYS includes a transcription_status attribute so Claude does
//     not need to guess "is empty transcript a bug or a silent file?".
//   - One request to one service: no retry (Loore could charge twice) and
//     no switch to the other service (the user did not choose it for this
//     audio).
// ─────────────────────────────────────────────────────────────────────

const VOICE_MAX_BYTES = 25 * 1024 * 1024

const GROQ_URL = 'https://api.groq.com/openai/v1/audio/transcriptions'
const LOORE_URL = 'https://mcp.loore.ai/v1/audio-transcribe'
// Up to 30 minutes of audio is accepted, so the answer can take a while.
const LOORE_TIMEOUT_MS = 120_000

// voice.model values: the Loore names, and the Groq names existing configs carry.
const LOORE_MODELS: ReadonlyMap<string, 'fast' | 'accurate'> = new Map([
  ['fast', 'fast'],
  ['accurate', 'accurate'],
  ['whisper-large-v3-turbo', 'fast'],
  ['whisper-large-v3', 'accurate'],
])

const LooreTranscript = z.object({ status: z.literal('ok'), result: z.object({ text: z.string() }) })

export interface VoiceEnv {
  LOORE_API_KEY?: string | undefined
  GROQ_API_KEY?: string | undefined
}

export interface VoiceTranscriptionInput {
  fileId: string
  durationSec?: number
  size?: number
  mime?: string
  // Dependency injection so tests can stub without spinning a Telegram
  // mock. Production wires this to telegramApi.downloadFile bound to the
  // inbox directory.
  downloadFile: (fileId: string) => Promise<{ path: string; mime?: string; size?: number }>
  // Optional override for tests — `fetch` global is used otherwise.
  fetchImpl?: typeof fetch
  // Optional file-reader override so unit tests can avoid touching disk.
  readFile?: (path: string) => Promise<Uint8Array>
  // Optional override of the Loore request timeout for tests.
  timeoutMs?: number
}

export interface VoiceTranscriptionResult {
  transcript?: string
  status: 'ok' | 'missing_key' | 'failed' | 'skipped'
  // Diagnostic for the log.
  errorMessage?: string
  // Plain words for the agent to pass on to the user. Loore only.
  reason?: string
}

interface VoiceService {
  name: 'loore' | 'groq'
  key: string
}

interface VoiceFile {
  blob: Blob
  filename: string
}

// The service this audio goes to, or nothing when its key is missing.
function voiceService(provider: AppConfig['voice']['provider'], env: VoiceEnv): VoiceService | undefined {
  const loore = env.LOORE_API_KEY?.trim()
  if (provider !== 'groq' && loore) return { name: 'loore', key: loore }
  if (provider !== 'loore' && env.GROQ_API_KEY) return { name: 'groq', key: env.GROQ_API_KEY }
  return undefined
}

// Redact any occurrence of the API key from a string. The full key also
// covers the "Bearer <key>" form an HTTP client may embed into an error.
function redactKey(message: string, key: string): string {
  return message.split(key).join('[REDACTED]')
}

export async function maybeTranscribeVoice(
  input: VoiceTranscriptionInput,
  config: AppConfig,
  env: VoiceEnv,
): Promise<VoiceTranscriptionResult> {
  // Voice provider can be disabled in config.json (provider: 'none').
  if (config.voice.provider === 'none') {
    return { status: 'skipped', errorMessage: 'voice provider disabled in config' }
  }
  const service = voiceService(config.voice.provider, env)
  if (!service) {
    return { status: 'missing_key' }
  }

  const fetchFn = input.fetchImpl ?? fetch
  // The one request this audio will make, fixed before the download: a key only ever goes to its own service.
  let send: (file: VoiceFile) => Promise<VoiceTranscriptionResult>
  if (service.name === 'groq') {
    send = file => transcribeWithGroq(file, service.key, config, fetchFn)
  } else {
    if (service.key.startsWith('loore_mgmt_')) {
      return looreRefusal('В LOORE_API_KEY указан главный ключ (loore_mgmt_): им нельзя расшифровывать голос. ' +
        'Создай в кабинете Loore «Ключ агента» и впиши его вместо главного.')
    }
    const model = LOORE_MODELS.get(config.voice.model)
    if (!model) {
      // The value is not echoed: the reason reaches the agent, and the field could hold a misplaced secret.
      return looreRefusal('Неизвестная модель в voice.model. Для Loore подходят fast, accurate, ' +
        'whisper-large-v3-turbo и whisper-large-v3.')
    }
    send = file => transcribeWithLoore(file, service.key, model, config.voice.language, fetchFn,
      input.timeoutMs ?? LOORE_TIMEOUT_MS)
  }

  // Size guard BEFORE download. `input.size` is the Telegram-reported
  // file size and is reliable for voice/audio attachments.
  if (input.size !== undefined && input.size > VOICE_MAX_BYTES) {
    return tooLarge(service, input.size)
  }

  try {
    const downloaded = await input.downloadFile(input.fileId)

    // Re-check actual size after download — Telegram metadata can lag.
    if (downloaded.size !== undefined && downloaded.size > VOICE_MAX_BYTES) {
      return tooLarge(service, downloaded.size)
    }

    // Read bytes — prefer injected reader, otherwise dynamic import of
    // node:fs/promises so the module stays usable from environments
    // where the test fully stubs downloadFile/readFile.
    let bytes: Uint8Array
    if (input.readFile) {
      bytes = await input.readFile(downloaded.path)
    } else {
      const fs = await import('node:fs/promises')
      bytes = await fs.readFile(downloaded.path)
    }

    // Groq Whisper validates by FILENAME extension and rejects `.oga` even
    // though the bytes are valid Ogg/Opus. Telegram voice messages always
    // arrive with the `.oga` extension, so it is sent as `.ogg`.
    const rawName = downloaded.path.split('/').pop() ?? 'voice.ogg'
    const file: VoiceFile = {
      blob: new Blob([new Uint8Array(bytes)], { type: downloaded.mime ?? input.mime ?? 'audio/ogg' }),
      filename: rawName.replace(/\.oga$/i, '.ogg'),
    }

    return await send(file)
  } catch (err) {
    // Loore answers for its own request, so this is the download or the read. The exception text can quote
    // the Telegram file link, which carries the bot token.
    if (service.name === 'loore') {
      return {
        status: 'failed',
        errorMessage: 'loore: the voice file could not be downloaded or read',
        reason: 'Не удалось скачать голосовое из Telegram или прочитать файл. Бот может скачать не больше 20 МБ. ' +
          'Отправь голосовое ещё раз или покороче.',
      }
    }
    const raw = err instanceof Error ? err.message : String(err)
    return {
      status: 'failed',
      errorMessage: redactKey(raw, service.key),
    }
  }
}

function looreRefusal(reason: string): VoiceTranscriptionResult {
  return { status: 'failed', errorMessage: reason, reason }
}

function tooLarge(service: VoiceService, size: number): VoiceTranscriptionResult {
  return {
    status: 'skipped',
    errorMessage: `file too large for whisper (${size} > ${VOICE_MAX_BYTES} bytes)`,
    ...(service.name === 'loore' ? { reason: 'Голосовое больше 25 МБ, это предел расшифровки Loore.' } : {}),
  }
}

async function transcribeWithGroq(
  file: VoiceFile,
  key: string,
  config: AppConfig,
  fetchFn: typeof fetch,
): Promise<VoiceTranscriptionResult> {
  const form = new FormData()
  form.append('file', file.blob, file.filename)
  form.append('model', config.voice.model)
  form.append('language', config.voice.language)
  form.append('response_format', 'text')

  const res = await fetchFn(GROQ_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}` },
    body: form,
  })

  if (!res.ok) {
    // Read body for diagnostic but redact the key just in case the
    // server echoes the Authorization header (some misconfigured proxies
    // do). Truncate to 200 chars like gateway.py:927.
    const rawBody = await res.text().catch(() => '')
    return {
      status: 'failed',
      errorMessage: `groq HTTP ${res.status}: ${redactKey(rawBody, key).slice(0, 200)}`,
    }
  }

  // Empty transcript = the audio was silent or unintelligible. Not
  // a failure of the pipeline — surface it as status=ok with empty
  // transcript so Claude can mention "I couldn't make out the audio"
  // instead of pretending the user typed nothing.
  return { transcript: (await res.text()).trim(), status: 'ok' }
}

async function transcribeWithLoore(
  file: VoiceFile,
  key: string,
  model: 'fast' | 'accurate',
  language: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<VoiceTranscriptionResult> {
  // Only the file itself: a Telegram file link carries the bot token, so `url` is never sent.
  const form = new FormData()
  form.append('file', file.blob, file.filename)
  form.append('model', model)
  if (/^[a-z]{2}$/i.test(language)) form.append('language', language)

  let status: number
  let raw: string
  try {
    const res = await fetchFn(LOORE_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
      body: form,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    status = res.status
    // An error answer keeps its status even when its body cannot be read.
    raw = await res.text().catch((err: unknown) => {
      if (res.ok) throw err
      return ''
    })
  } catch (err) {
    const timedOut = err instanceof Error && err.name === 'TimeoutError'
    return {
      status: 'failed',
      errorMessage: `loore request: ${redactKey(err instanceof Error ? err.message : String(err), key)}`,
      reason: timedOut
        ? `Loore не ответил за ${Math.round(timeoutMs / 1000)} с. Мост не отправляет голосовое повторно.`
        : 'Не удалось связаться с Loore. Отправь голосовое позже.',
    }
  }

  const body = parseJson(raw)
  const ok = status >= 200 && status < 300
  const success = LooreTranscript.safeParse(body)
  if (ok && success.success) return { status: 'ok', transcript: success.data.result.text.trim() }

  const codes = errorCodes(body)
  // Silent audio comes as an error; it is the same as an empty transcript.
  if (silentAudio(body, codes)) return { status: 'ok', transcript: '' }

  // No part of the body is logged: it may hold the owner's words, or the key escaped or split so that
  // exact-match redaction misses it. A code that is a piece of the key is left out too.
  const code = [...codes].find(found => MACHINE_CODE.test(found) && !key.includes(found))
  return {
    status: 'failed',
    errorMessage: `loore HTTP ${status}${code ? ` ${code}` : ''}`,
    reason: looreReason(codes.has('needs_user_confirmation') ? 428 : status),
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const MACHINE_CODE = /^[a-z_]{1,40}$/
const CODE_FIELDS: ReadonlySet<string> = new Set(['code', 'error', 'error_code', 'reason'])

// Loore puts codes in different places (`error`, `issues[].code`, `details`), so the known field names are
// searched at any depth. A code mentioned inside a message does not count.
function errorCodes(value: unknown, depth = 0, found = new Set<string>()): Set<string> {
  if (depth > 4 || typeof value !== 'object' || value === null) return found
  for (const [name, item] of Object.entries(value)) {
    if (typeof item !== 'string') errorCodes(item, depth + 1, found)
    else if (CODE_FIELDS.has(name)) found.add(item)
  }
  return found
}

// `details` may carry the code itself, alone or in a list; anything else there is free text.
function silentAudio(body: unknown, codes: ReadonlySet<string>): boolean {
  if (codes.has('no_speech')) return true
  if (typeof body !== 'object' || body === null || !('details' in body)) return false
  return [body.details].flat().includes('no_speech')
}

function looreReason(status: number): string {
  if (status === 401) return 'Loore не принял ключ (401): он неверный или отозван. Создай новый ключ агента и впиши его в LOORE_API_KEY.'
  if (status === 402) return 'В Loore не хватает монет (402). Пополни баланс в Loore и отправь голосовое ещё раз.'
  if (status === 403) return 'Loore отказал (403): у этого ключа нет права на расшифровку. Проверь права ключа в кабинете Loore.'
  if (status === 413) return 'Loore не принял файл (413): он слишком большой. Отправь голосовое покороче.'
  if (status === 428) return 'Loore просит подтвердить этот расход (428). Мост сам ничего не подтверждает; монеты не списаны.'
  if (status === 429) return 'Слишком много запросов к Loore (429). Отправь голосовое позже.'
  if (status >= 500) return `Loore вернул ошибку ${status}: сервис расшифровки временно недоступен. Отправь голосовое позже.`
  if (status >= 200 && status < 300) return 'Loore прислал ответ без расшифровки. Отправь голосовое позже.'
  return `Loore отклонил запрос (HTTP ${status}).`
}

// ─────────────────────────────────────────────────────────────────────
// Photo download (post-allowlist).
//
// Ports gateway.py:863-901 photo branch. The Bot API getFile call gives
// us a relative `file_path` we suffix onto the file-CDN URL with the
// bot token. We persist into the inbox directory under a name derived
// from the unique_id + extension so Claude can Read the file later via
// download_attachment.
//
// Returns `undefined` on any failure — callers should still emit a
// descriptor without `local_path`, so Claude knows the file exists
// and can re-request it via the download_attachment tool.
// ─────────────────────────────────────────────────────────────────────

interface GetFileResult {
  file_id?: string
  file_unique_id?: string
  file_path?: string
  file_size?: number
}

export interface BotApiForDownload {
  api: {
    getFile: (fileId: string) => Promise<GetFileResult>
  }
}

export interface DownloadPhotoDeps {
  fetchImpl?: typeof fetch
  writeFile?: (path: string, data: Uint8Array) => Promise<void>
  mkdir?: (path: string) => Promise<void>
  now?: () => number
}

export async function downloadPhotoToInbox(
  bot: BotApiForDownload,
  token: string,
  fileId: string,
  inboxDir: string,
  deps: DownloadPhotoDeps = {},
): Promise<string | undefined> {
  return downloadFileToInbox(bot, token, fileId, inboxDir, deps, 'jpg')
}

/**
 * Same download, with the extension fallback as a parameter.
 *
 * Telegram's `file_path` usually carries the real extension, but not always.
 * Defaulting a document to `jpg` would hand the agent an `archive.jpg` that
 * every later Read/open misreads — so documents fall back to `bin` instead
 * (2026-11-17).
 *
 * @param bot - Bot API handle exposing getFile.
 * @param token - Bot token, used to build the file-CDN URL.
 * @param fileId - Telegram file_id to fetch.
 * @param inboxDir - Directory the file is written into.
 * @param deps - Injectable fetch/fs/clock for tests.
 * @param fallbackExt - Extension used when `file_path` carries none.
 * @returns Absolute path of the written file, or undefined on any failure.
 */
export async function downloadFileToInbox(
  bot: BotApiForDownload,
  token: string,
  fileId: string,
  inboxDir: string,
  deps: DownloadPhotoDeps = {},
  fallbackExt = 'bin',
): Promise<string | undefined> {
  const fetchFn = deps.fetchImpl ?? fetch
  try {
    const file = await bot.api.getFile(fileId)
    if (!file.file_path) return undefined

    // 20MB Bot API download cap — matches Telegram's documented limit
    // and gateway.py:873 TG_MAX_FILE_MB default.
    const maxBytes = 20 * 1024 * 1024
    if (file.file_size !== undefined && file.file_size > maxBytes) return undefined

    const url = `https://api.telegram.org/file/bot${token}/${file.file_path}`
    const res = await fetchFn(url)
    if (!res.ok) return undefined
    const buf = new Uint8Array(await res.arrayBuffer())

    const rawExt = file.file_path.includes('.')
      ? (file.file_path.split('.').pop() ?? fallbackExt)
      : fallbackExt
    const ext = rawExt.replace(/[^a-zA-Z0-9]/g, '') || fallbackExt
    // Neutral fallback: this helper serves documents too, so a missing
    // file_unique_id must not name an archive `<ts>-photo.zip`.
    const uniqueId = (file.file_unique_id ?? '').replace(/[^a-zA-Z0-9_-]/g, '') || 'file'
    const ts = deps.now ? deps.now() : Date.now()
    const path = `${inboxDir}/${ts}-${uniqueId}.${ext}`

    if (deps.mkdir) {
      await deps.mkdir(inboxDir)
    } else {
      const fs = await import('node:fs/promises')
      await fs.mkdir(inboxDir, { recursive: true })
    }
    if (deps.writeFile) {
      await deps.writeFile(path, buf)
    } else {
      const fs = await import('node:fs/promises')
      await fs.writeFile(path, buf)
    }
    return path
  } catch {
    // Any failure → undefined; caller emits descriptor without local_path.
    return undefined
  }
}
