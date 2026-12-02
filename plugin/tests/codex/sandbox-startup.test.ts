// Issue #36: the production bridge as a process, with a fake Codex whose sandbox runs nothing.
import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NO_NETWORK } from './no-network.js'

const DEAD = 'песочница не может выполнять команды'
const root = mkdtempSync(join(tmpdir(), 'krot-sandbox-startup-'))
let bridge: ReturnType<typeof Bun.spawn> | undefined
afterEach(async () => {
  bridge?.kill('SIGKILL')
  await bridge?.exited
  rmSync(root, { recursive: true, force: true })
})

const lines = (name: string) => existsSync(join(root, name)) ? readFileSync(join(root, name), 'utf8').split('\n').filter(Boolean) : []
async function until(what: string, condition: () => boolean): Promise<void> {
  for (const end = Date.now() + 20_000; !condition(); await Bun.sleep(25)) {
    if (Date.now() > end) throw new Error([`no ${what}`, ...lines('log').slice(-30), ...lines('codex'), ...lines('sent')].join('\n'))
  }
}

test('[#36] the bridge probes the sandbox and tells the owner once per start, not once per message', async () => {
  for (const dir of ['bin', 'home', 'workspace', 'state']) mkdirSync(join(root, dir), { mode: 0o700 })
  // Answers the handshake, fails every sandboxed command and refuses to open a thread.
  writeFileSync(join(root, 'bin', 'codex'), `#!${process.execPath}
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
if (process.argv[2] !== 'app-server') process.exit(0)
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line)
  if (id === undefined) continue
  appendFileSync(${JSON.stringify(join(root, 'codex'))}, method + '\\n')
  const answer = method.startsWith('thread/') ? { error: { code: -32603, message: 'no threads here' } }
    : { result: method === 'command/exec' ? { exitCode: 1, stdout: '', stderr: 'bwrap: setting up uid map: Permission denied' }
      : method === 'account/read' ? { account: { type: 'chatgpt' } } : {} }
  process.stdout.write(JSON.stringify({ id, ...answer }) + '\\n')
}
`, { mode: 0o755 })
  const start = () => Bun.spawn([process.execPath, '--no-env-file', '--preload', join(import.meta.dir, 'fake-telegram-preload.ts'),
    join(import.meta.dir, '../../src/codex/server.ts')], {
    cwd: root, stdin: 'ignore', stdout: 'ignore', stderr: Bun.file(join(root, 'log')),
    env: {
      ...NO_NETWORK, PATH: `${join(root, 'bin')}:/usr/bin:/bin`, HOME: join(root, 'home'), CODEX_HOME: join(root, 'home', '.codex'), TMPDIR: root,
      FAKE_TELEGRAM_DIR: root, TELEGRAM_BOT_TOKEN: '123456:TEST-token', TELEGRAM_EXPECTED_BOT_ID: '123456',
      TELEGRAM_ALLOWED_USER_IDS: '42', TELEGRAM_ALLOWED_CHAT_IDS: '42',
      TELEGRAM_WORKSPACE_ROOT: join(root, 'workspace'), TELEGRAM_STATE_DIR: join(root, 'state'),
    },
  })
  const notices = () => lines('sent').filter(line => line.includes(DEAD))
  const count = (method: string) => lines('codex').filter(line => line === method).length
  bridge = start()
  await until('sandbox notice', () => notices().length > 0)
  for (const id of [1, 2]) {
    const before = count('thread/start')
    writeFileSync(join(root, 'updates'), JSON.stringify([{ update_id: id, message: {
      message_id: id, date: Math.floor(Date.now() / 1000), text: `привет ${id}`,
      from: { id: 42, is_bot: false, first_name: 'Owner' }, chat: { id: 42, type: 'private', first_name: 'Owner' },
    } }]))
    await until(`thread request for message ${id}`, () => count('thread/start') > before)
  }
  expect(notices()).toHaveLength(1)
  expect(notices()[0]).toContain('setting up uid map')
  expect(count('command/exec')).toBe(1)

  bridge.kill('SIGTERM')
  await bridge.exited
  bridge = start()
  await until('notice of the second start', () => notices().length > 1)
  expect(notices()).toHaveLength(2)
  expect(count('command/exec')).toBe(2)
}, 60_000)
