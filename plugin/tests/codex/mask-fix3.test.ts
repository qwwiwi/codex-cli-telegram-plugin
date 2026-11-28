// v0.6.2 fix loop 1: a rescrub while an outbox piece is on the wire.
import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'

import { createLogger } from '../../src/log.js'
import { Outbox, type OutboxSendFn } from '../../src/safety/outbox.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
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

for (const [name, word] of [['a shorter marker', 'луна-река-звезда-ветер-лес'], ['a longer marker', 'Kot7']] as const) {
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

test('[1] Astra cuts [4000,4010] -> [4000,4004]: the tail after the in-flight piece still goes whole', async () => {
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
