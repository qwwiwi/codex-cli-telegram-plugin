// O1-14 sink census: the raw writers of owner memory and owner work are called only from owner-effects.ts,
// where every entry point takes an OwnerTurnOrigin; session roles are written only by registerThread.
import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const dir = join(import.meta.dir, '..', '..', 'src', 'codex')

// Allowed places per raw call. `conversation-export.ts` only renders history: a file marker becomes a
// placeholder line there and nothing is sent.
const sinks: Array<{ call: RegExp; allowed: readonly string[] }> = [
  { call: /\bleases\.recordQuestion\(/u, allowed: ['owner-effects.ts'] },
  { call: /\.setPendingOwnerTask\(/u, allowed: ['owner-effects.ts'] },
  { call: /(?<!function )\bextractAttachments\(/u, allowed: ['owner-effects.ts', 'conversation-export.ts'] },
  { call: /\bbrain\.openQuestions\(/u, allowed: ['owner-effects.ts'] },
  { call: /\bsessions\.register\(/u, allowed: ['brain-bridge.ts'] },
]

test('O1-14 owner sinks are called only from owner-effects.ts and roles are written only by registerThread', () => {
  const found: string[] = []
  for (const name of readdirSync(dir).filter(file => file.endsWith('.ts'))) {
    const lines = readFileSync(join(dir, name), 'utf8').split('\n')
    for (const [index, line] of lines.entries()) {
      for (const sink of sinks) {
        if (sink.call.test(line) && !sink.allowed.includes(name)) found.push(name + ':' + (index + 1) + ' ' + line.trim())
      }
    }
  }
  expect(found).toEqual([])
  // Inside the bridge the one registry write lives in registerThread.
  const bridge = readFileSync(join(dir, 'brain-bridge.ts'), 'utf8')
  const writes = [...bridge.matchAll(/\bsessions\.register\(/gu)].length
  expect(writes).toBe(1)
  const body = bridge.slice(bridge.indexOf('async function registerThread('))
  expect(bridge.includes('async function registerThread(')).toBe(true)
  expect(body.slice(0, body.indexOf('\n  }\n')).includes('sessions.register(')).toBe(true)
})
