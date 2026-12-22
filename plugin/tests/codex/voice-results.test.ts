// One voice message is one paid request: the first answer for an update is reused while the inbox holds it.
import { expect, test } from 'bun:test'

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

test('the oldest entry makes room when the bound is reached', async () => {
  const c = counter(new VoiceResults(2))
  for (const id of [1, 2, 3]) await c.ask(id)
  await c.ask(3)
  await c.ask(2)
  expect(c.requests()).toBe(3)
  await c.ask(1)
  expect(c.requests()).toBe(4)
})
