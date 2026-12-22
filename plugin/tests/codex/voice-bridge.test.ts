// A voice message through the production bridge as a process: fake Telegram, fake Loore and a fake Codex.
// Proves the wiring (the Loore key reaches the transcription, the transcript reaches Codex) and that the key
// reaches neither the Codex process, a Telegram message, the log nor a file in the state directory.
import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NO_NETWORK } from './no-network.js'

const KEY = 'loore_live_' + 'Ee5-Ff6_'.repeat(4)
const roots: string[] = []
let bridge: ReturnType<typeof Bun.spawn> | undefined
afterEach(async () => {
  bridge?.kill('SIGKILL')
  await bridge?.exited
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function everyFile(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? everyFile(join(dir, entry.name)) : entry.isFile() ? [join(dir, entry.name)] : [])
}

const ownerMessage = (id: number, content: object) => ({ update_id: id, message: {
  message_id: id, date: Math.floor(Date.now() / 1000), ...content,
  from: { id: 42, is_bot: false, first_name: 'Owner' }, chat: { id: 42, type: 'private', first_name: 'Owner' },
} })
const voice = { voice: { file_id: 'voice', file_unique_id: 'unique', duration: 2, file_size: 5 } }

function startBridge(loore: { status: number; body: unknown }, first: object) {
  const root = mkdtempSync(join(tmpdir(), 'krot-voice-bridge-'))
  roots.push(root)
  for (const dir of ['bin', 'home', 'workspace', 'state']) mkdirSync(join(root, dir), { mode: 0o700 })
  const file = (name: string) => join(root, name)
  const read = (name: string) => existsSync(file(name)) ? readFileSync(file(name), 'utf8') : ''
  // The fake App Server records its environment, then behaves like the usual fake.
  writeFileSync(file('bin/codex'), `#!${process.execPath}
import { writeFileSync } from 'node:fs'
if (process.argv[2] !== 'app-server') process.exit(0)
writeFileSync(${JSON.stringify(file('codex-env'))}, JSON.stringify(process.env))
process.env.KROT_FAKE_LOG = ${JSON.stringify(file('codex'))}
process.env.KROT_FAKE_TURN_GATE = ${JSON.stringify(file('turn-gate'))}
// The fake takes its first argument as the account type.
process.argv.splice(2)
await import(${JSON.stringify(join(import.meta.dir, 'fake-app-server.ts'))})
`, { mode: 0o755 })
  writeFileSync(file('loore-answer'), JSON.stringify(loore))
  writeFileSync(file('updates'), JSON.stringify([first]))
  bridge = Bun.spawn([process.execPath, '--no-env-file', '--preload', join(import.meta.dir, 'fake-telegram-preload.ts'),
    join(import.meta.dir, '../../src/codex/server.ts')], {
    cwd: root, stdin: 'ignore', stdout: 'ignore', stderr: Bun.file(file('log')),
    env: {
      ...NO_NETWORK, PATH: `${file('bin')}:/usr/bin:/bin`, HOME: file('home'), CODEX_HOME: file('home/.codex'),
      TMPDIR: root, FAKE_TELEGRAM_DIR: root, TELEGRAM_BOT_TOKEN: '123456:TEST-token', TELEGRAM_EXPECTED_BOT_ID: '123456',
      TELEGRAM_ALLOWED_USER_IDS: '42', TELEGRAM_ALLOWED_CHAT_IDS: '42',
      TELEGRAM_WORKSPACE_ROOT: file('workspace'), TELEGRAM_STATE_DIR: file('state'), LOORE_API_KEY: KEY,
    },
  })
  const turns = () => read('codex').split('\n').filter(line => line.includes('"method":"turn/start"'))
  const until = async (what: string, ready: () => boolean) => {
    for (const end = Date.now() + 25_000; !ready(); await Bun.sleep(25)) {
      if (Date.now() > end) throw new Error([what, read('log').slice(-3000), read('codex').slice(-2000)].join('\n'))
    }
  }
  const stop = async () => {
    await Bun.sleep(300)
    bridge!.kill('SIGTERM')
    await bridge!.exited
  }
  return { file, read, turns, until, stop }
}

async function runVoice(loore: { status: number; body: unknown }) {
  const { file, read, turns, until, stop } = startBridge(loore, ownerMessage(1, voice))
  await until('no turn', () => turns().length > 0)
  await stop()
  const stored = everyFile(file('state')).map(path => readFileSync(path, 'utf8')).join('\n')
  return { turn: turns()[0]!, request: read('loore'), env: read('codex-env'), codex: read('codex'),
    log: read('log'), sent: read('sent'), stored }
}

test('a voice message is transcribed through Loore and the key stays in the bridge', async () => {
  const run = await runVoice({ status: 200, body: { status: 'ok', result: { text: 'добавь график продаж' } } })
  expect(run.turn).toContain('добавь график продаж')
  expect(JSON.parse(run.request)).toEqual({
    url: 'https://mcp.loore.ai/v1/audio-transcribe', authorization: `Bearer ${KEY}`,
    fields: ['file', 'model', 'language'],
  })
  expect(run.env).toContain('CODEX_HOME')
  expect(run.env).not.toContain('LOORE_API_KEY')
  for (const text of [run.env, run.codex, run.log, run.sent, run.stored]) expect(text).not.toContain(KEY)
}, 60_000)

test('a Loore error that echoes the key reaches Codex as a reason without it', async () => {
  const run = await runVoice({ status: 402, body: { error: { code: 'payment_required', message: 'Bearer ' + KEY } } })
  expect(run.turn).toContain('Пополни баланс в Loore')
  expect(run.log).toContain('voice transcription failed')
  for (const text of [run.codex, run.log, run.sent, run.stored]) expect(text).not.toContain('Ee5-Ff6_')
}, 60_000)

test('a voice whose steer is refused because the turn ended is paid for once', async () => {
  const run = startBridge({ status: 200, body: { status: 'ok', result: { text: 'добавь график продаж' } } },
    ownerMessage(1, { text: 'hold-this-turn' }))
  await run.until('no first turn', () => run.turns().length === 1)
  await Bun.sleep(300)
  writeFileSync(run.file('loore-hold'), '')
  writeFileSync(run.file('updates'), JSON.stringify([ownerMessage(2, voice)]))
  await run.until('no Loore request', () => run.read('loore') !== '')
  // The owner turn ends while Loore is still answering, so the steer is refused and the voice is queued.
  writeFileSync(run.file('turn-gate'), '')
  await run.until('the first turn did not end', () => run.read('sent').includes('held turn done'))
  writeFileSync(run.file('loore-release'), '')
  await run.until('the voice got no turn of its own', () => run.turns().length === 2)
  await run.stop()
  expect(run.turns()[1]).toContain('добавь график продаж')
  expect(run.read('codex')).not.toContain('"method":"turn/steer"')
  expect(run.read('loore').trim().split('\n')).toHaveLength(1)
}, 60_000)
