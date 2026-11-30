import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CodexSession } from '../../src/codex/session.js'
import { renderHud } from '../../src/status/context-hud.js'

// Prompt-cache behaviour of the bridge's one main thread: the model is sent only when it changes, every token-usage
// notification reaches the cache counters and the HUD shows the cache hit share of the last main request.
// (Side threads and their forks are gone since the single session, docs/design/single-session.md S5.)

const dirs: string[] = []
const sessions: CodexSession[] = []

type Logged = { method: string; params: Record<string, unknown> }

function fixture(options: {
  model?: () => string | undefined
  onTokenUsage?: (threadId: string, tokenUsage: unknown) => void
} = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'krot-codex-cache-'))
  dirs.push(cwd)
  const log = join(cwd, 'requests.jsonl')
  const session = new CodexSession({
    cwd: import.meta.dir, stateFile: join(cwd, 'thread.json'),
    env: { ...process.env, KROT_FAKE_LOG: log },
    command: [process.execPath, join(import.meta.dir, 'fake-app-server.ts'), 'chatgpt'],
    ...(options.model ? { selectedModel: options.model } : {}),
    ...(options.onTokenUsage ? { onTokenUsage: options.onTokenUsage } : {}),
  }, () => {})
  sessions.push(session)
  const requests = (method?: string): Logged[] => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [])
    .filter(Boolean).map(line => JSON.parse(line) as Logged).filter(entry => !method || entry.method === method)
  return { session, requests }
}

afterEach(() => {
  for (const session of sessions.splice(0)) session.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test('a turn sends the model only when it differs from the thread model', async () => {
  let model: string | undefined = 'gpt-test'
  const { session, requests } = fixture({ model: () => model })
  await session.initialize()
  await session.run('один')
  await session.run('два')
  model = 'gpt-other'
  await session.run('три')
  await session.run('четыре')
  const sent = requests('turn/start').map(entry => entry.params.model)
  // The thread opened on gpt-test, so only the switch to gpt-other carries a model.
  expect(sent).toEqual([undefined, undefined, 'gpt-other', undefined])
  expect(session.status.model).toBe('gpt-other')
})

test('[R14] the HUD shows the cache share of the last main request and omits it when unknown', async () => {
  const { session } = fixture()
  await session.initialize()
  await session.run('usage:cached')
  expect(session.status.usage).toEqual({ usedTokens: 5000, windowTokens: 100000, cachePercent: 82 })
  expect(renderHud(session.status.usage ?? null, 100000).text).toBe('🧠 <b>Контекст</b>: ▰▱▱▱▱▱▱▱▱▱ 5% (5k / 100k) · кеш 82%')
  await session.run('usage:plain')
  expect(session.status.usage).toEqual({ usedTokens: 5000, windowTokens: 100000 })
  expect(renderHud(session.status.usage ?? null, 100000).text).toBe('🧠 <b>Контекст</b>: ▰▱▱▱▱▱▱▱▱▱ 5% (5k / 100k)')
})

test('every Codex token-usage notification of the main thread reaches the cache counters', async () => {
  const usageEvents: { threadId: string; tokenUsage: unknown }[] = []
  const { session } = fixture({ onTokenUsage: (threadId, tokenUsage) => { usageEvents.push({ threadId, tokenUsage }) } })
  await session.initialize()
  await session.run('usage:cached')
  const mainThread = session.currentThread
  if (!mainThread) throw new Error('main thread did not start')
  expect(usageEvents.map(event => event.threadId)).toContain(mainThread)
  expect(usageEvents.find(event => event.threadId === mainThread)?.tokenUsage)
    .toMatchObject({ last: { inputTokens: 4000, cachedInputTokens: 3280 } })
})
