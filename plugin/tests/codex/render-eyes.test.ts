import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'

import { RenderEyes, type RenderDiff } from '../../src/codex/render-eyes.js'
import { createLogger } from '../../src/log.js'

const filename = 'render-diffs.json'

test('[R42] loading legacy render history atomically purges excerpts once and keeps current diffs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'krot-render-history-'))
  try {
    const file = join(dir, filename)
    const current: RenderDiff = { ts: '2026-11-27T11:20:00.000Z', messageIds: [300], formats: ['HTML'],
      collapsedBlankLines: 0, degradations: [{ kind: 'raw_markup', code: 'tag' }] }
    const legacy = { ...current, messageIds: [299],
      degradations: [{ kind: 'raw_markup', shown: '<id blue>', expected: 'formatting', literal: false }] }
    writeFileSync(file, JSON.stringify({ diffs: [legacy, current] }))
    const originalInode = statSync(file).ino
    expect(new RenderEyes({ file }).recent()).toEqual([current])
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ diffs: [current] })
    expect(readdirSync(dir)).toEqual([filename])
    const rewrittenInode = statSync(file).ino
    expect(rewrittenInode).not.toBe(originalInode)
    expect(new RenderEyes({ file }).recent()).toEqual([current])
    expect(statSync(file).ino).toBe(rewrittenInode)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test.each([
  ['invalid JSON', '{"diffs": [damaged content'],
  ['invalid shape', '{"diffs": "damaged content"}'],
])('[R42] loading corrupt render history (%s) moves it aside and warns once', (_label, body) => {
  const dir = mkdtempSync(join(tmpdir(), 'krot-render-history-'))
  try {
    const file = join(dir, filename)
    writeFileSync(file, body)
    const warnings: unknown[] = []
    const stream = new Writable({ write(_chunk, _encoding, done) { done() } })
    const log = createLogger('test', { stream, sink: (level, _name, message, context) => {
      if (level === 'warn') warnings.push({ message, context })
    } })
    expect(new RenderEyes({ file, log }).recent()).toEqual([])
    expect(existsSync(file)).toBe(false)
    const files = readdirSync(dir)
    expect(files).toHaveLength(1)
    const [moved] = files
    if (!moved) throw new Error('Missing corrupt history backup')
    expect(moved.startsWith(filename + '.corrupt-')).toBe(true)
    expect(readFileSync(join(dir, moved), 'utf8')).toBe(body)
    expect(new RenderEyes({ file, log }).recent()).toEqual([])
    expect(warnings).toEqual([{ message: expect.stringMatching(/corrupt render history/i), context: { area: 'render' } }])
    expect(JSON.stringify(warnings)).not.toContain('damaged content')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
