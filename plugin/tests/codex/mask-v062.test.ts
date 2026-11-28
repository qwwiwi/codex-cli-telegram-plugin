// v0.6.2 masking: words registered after a reply was prepared. The queue file (rescrubbed at registration and on
// every save), the seam between two real messages of a tool reply, and a staged reply.txt document.
import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'

import type { SendMessageOpts } from '../../src/channel/tools.js'
import { mainOrigin } from '../../src/codex/turn-origin.js'
import { createLogger } from '../../src/log.js'
import { Outbox, type OutboxSendFn } from '../../src/safety/outbox.js'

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
