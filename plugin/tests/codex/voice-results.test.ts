// One voice message is one paid request: the first answer for an update is reused while the inbox holds it.
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Message } from 'grammy/types'

import { CodexInbox } from '../../src/codex/inbox.js'
import { ownerProvenance } from '../../src/codex/provenance.js'
import { VoiceResults } from '../../src/codex/voice-results.js'
import type { VoiceTranscriptionResult } from '../../src/telegram/media.js'

function counter(results = new VoiceResults()) {
  let requests = 0
  const ask = (id: number) => results.once(id, async (): Promise<VoiceTranscriptionResult> =>
    ({ status: 'ok', transcript: `request ${++requests}` }))
  return { results, ask, requests: () => requests }
}

test('a second read of one update awaits the request already in flight', async () => {
  const c = counter()
  const [first, second] = await Promise.all([c.ask(1), c.ask(1)])
  expect(second).toBe(first)
  expect(c.requests()).toBe(1)
})

test('a finished update is dropped and a held one is kept', async () => {
  const c = counter()
  await c.ask(1)
  await c.ask(2)
  c.results.retain(id => id === 2)
  await c.ask(2)
  expect(c.requests()).toBe(2)
  await c.ask(1)
  expect(c.requests()).toBe(3)
})

// The inbox keeps every owner message, so its queue outgrows the 16 it lets foreign input fill.
test('a queued voice keeps its answer while later steers are refused', async () => {
  const root = mkdtempSync(join(tmpdir(), 'krot-voice-results-'))
  try {
    const inbox = new CodexInbox(root, 42)
    const results = new VoiceResults()
    const paid: number[] = []
    const read = (id: number) => results.once(id, async (): Promise<VoiceTranscriptionResult> => {
      paid.push(id)
      return { status: 'ok', transcript: `voice ${id}` }
    })
    const voice = (id: number): Message.VoiceMessage => ({
      message_id: id, date: 1,
      chat: { id: 42, type: 'private', first_name: 'Owner' },
      from: { id: 42, is_bot: false, first_name: 'Owner' },
      voice: { file_id: `voice-${id}`, file_unique_id: `voice-${id}`, duration: 1 },
    })
    // The server's startNext: finished answers go first, then the next message is claimed and read.
    const startNext = async (): Promise<number> => {
      results.retain(id => inbox.holds(id))
      const id = inbox.take()![0]!.message_id
      await read(id)
      return id
    }
    // The server's refused steer: reserved in the inbox before the request, so a concurrent startNext keeps it.
    const refusedSteer = async (id: number) => {
      expect(inbox.beginFollowUp(voice(id), ownerProvenance)).toBe('accepted')
      const answer = read(id)
      results.retain(held => inbox.holds(held))
      expect(read(id)).toBe(answer)
      await answer
      inbox.finishFollowUp(id, true)
    }

    // Fifteen voices wait for a turn that cannot be steered yet; voice A (100) is steered and refused.
    const earlier = Array.from({ length: 15 }, (_, index) => index + 1)
    for (const id of earlier) expect(inbox.receive(voice(id), ownerProvenance)).toBe('accepted')
    await refusedSteer(100)
    for (const id of earlier) {
      expect(await startNext()).toBe(id)
      await refusedSteer(100 + id)
      inbox.finish(id)
    }
    expect(await startNext()).toBe(100)

    expect(paid.filter(id => id === 100)).toHaveLength(1)
    expect(paid).toHaveLength(31)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
