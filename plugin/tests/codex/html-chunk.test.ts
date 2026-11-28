// Long formatted replies are split into Telegram HTML parts. Telegram counts a message's length after
// entity parsing (`&amp;` is one character, tags are none) and rejects a part over 4096 characters, so each
// part must have balanced tags, fit the limit as Telegram measures it, and lose no text.

import { expect, test } from 'bun:test'

import { plainTextWithLinks, splitMessage, splitPlainMessage } from '../../src/format/chunk.js'
import { escapeHtml, markdownToTelegramHtml } from '../../src/format/html.js'

// Independent oracle for valid input: drop tags, decode the entities Telegram supports.
function visibleText(html: string): string {
  return html.replace(/<br\s*\/?>/giu, '\n').replace(/<[^>]*>/gu, '')
    .replace(/&lt;/gu, '<').replace(/&gt;/gu, '>').replace(/&quot;/gu, '"')
    .replace(/&#(\d+);/gu, (_m, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/gu, '&')
}

function hasBalancedTags(html: string): boolean {
  const stack: string[] = []
  for (const [tag, closing, rawName] of html.matchAll(/<(\/?)([a-z][\w-]*)(?=[\s/>])(?:"[^"]*"|'[^']*'|[^<>"'])*>/giu)) {
    const name = rawName?.toLowerCase()
    if (name === undefined || name === 'br' || tag.endsWith('/>')) continue
    if (closing === '/') {
      if (stack.pop() !== name) return false
    } else {
      stack.push(name)
    }
  }
  return stack.length === 0
}

test('the tag-balance check rejects malformed chunks', () => {
  expect(hasBalancedTags('<b>text')).toBe(false)
  expect(hasBalancedTags('text</b>')).toBe(false)
  expect(hasBalancedTags('<b><i>text</b></i>')).toBe(false)
  expect(hasBalancedTags('<b>text<br><br /></b>')).toBe(true)
})

// Deterministic PRNG so a failure reproduces.
function prng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const words = ['Привет', 'text', '&', '<', '>', '"', 'a&b', '😀', 'x', '\n', '\n\n', ' ', 'длинное-слово', '&&&&&&&&']
const tags = ['b', 'i', 'u', 's', 'code', 'tg-spoiler', 'a href="https://example.com/?a=1&amp;b=2"',
  'blockquote expandable', 'pre', 'em', 'strong']

function randomHtml(next: () => number, depth = 0): string {
  let out = ''
  const parts = 1 + Math.floor(next() * 12)
  for (let part = 0; part < parts; part++) {
    if (depth < 3 && next() < 0.3) {
      const tag = tags[Math.floor(next() * tags.length)]!
      out += `<${tag}>` + randomHtml(next, depth + 1) + `</${tag.split(' ')[0]}>`
    } else {
      const count = 1 + Math.floor(next() * 30)
      for (let i = 0; i < count; i++) out += escapeHtml(words[Math.floor(next() * words.length)]!) + ' '
    }
  }
  return out
}

function expectSafeParts(html: string, max: number): void {
  const parts = splitMessage(html, max)
  for (const part of parts) {
    expect(hasBalancedTags(part)).toBe(true)
    expect(visibleText(part).length).toBeLessThanOrEqual(max)
    expect(visibleText(part).trim().length).toBeGreaterThan(0)
  }
  // Trailing whitespace alone is not a part (Telegram trims message edges and refuses an empty one).
  expect(parts.map(visibleText).join('').trimEnd()).toBe(visibleText(html).trimEnd())
}

test('random formatted inputs split within the limit and keep the visible text', () => {
  for (let seed = 1; seed <= 300; seed++) {
    const next = prng(seed)
    let html = ''
    while (html.length < 2_000) html += randomHtml(next)
    const max = 40 + Math.floor(next() * 400)
    expectSafeParts(html, max)
  }
})

test('the Markdown renderer output of a long reply splits within the Telegram limit', () => {
  for (let seed = 1; seed <= 20; seed++) {
    const next = prng(seed)
    const lines: string[] = []
    while (lines.join('\n').length < 20_000) {
      const word = (): string => words[Math.floor(next() * words.length)]!.replace(/\n/gu, '')
      const line = Array.from({ length: 5 + Math.floor(next() * 40) }, word).join(' ')
      lines.push(next() < 0.3 ? `**${line}**` : next() < 0.5 ? `_${line}_` : line)
      if (next() < 0.3) lines.push('')
    }
    expectSafeParts(markdownToTelegramHtml(lines.join('\n')), 4000)
  }
})

test('a bold span of 5,000 ampersands splits on entity boundaries into bold parts within the limit', () => {
  const html = markdownToTelegramHtml('**' + '&'.repeat(5_000) + '**')
  const parts = splitMessage(html)
  expect(parts.length).toBe(2)
  for (const part of parts) {
    expect(part.startsWith('<b>')).toBe(true)
    expect(part.endsWith('</b>')).toBe(true)
    expect(visibleText(part).length).toBeLessThanOrEqual(4000)
  }
  expectSafeParts(html, 4000)
})

test('a bold span of 900 ampersands is one part: Telegram counts each entity as one character', () => {
  const html = markdownToTelegramHtml('**' + '&'.repeat(900) + '**')
  expect(html.length).toBeGreaterThan(4096)
  expect(splitMessage(html)).toEqual([html])
})

test('a cut never lands inside an opening tag or an entity', () => {
  for (let offset = 0; offset < 12; offset++) {
    const html = 'x'.repeat(30 + offset) + '<b>bold &amp; more</b> tail &quot;quoted&quot; end'
    expectSafeParts(html, 32)
  }
})

test('plain text splits by its raw length and never gets tags inserted', () => {
  const text = ('<b>не тег</b> &amp; ' + 'слово '.repeat(10) + '\n').repeat(60)
  const parts = splitPlainMessage(text, 200)
  expect(parts.length).toBeGreaterThan(1)
  for (const part of parts) expect(part.length).toBeLessThanOrEqual(200)
  expect(parts.join('')).toBe(text)
})

test('a paragraph cut keeps the closing tags that follow it in the same part', () => {
  const html = '<b>' + 'a'.repeat(30) + '\n\n</b>' + 'b'.repeat(30)
  expect(splitMessage(html, 40)).toEqual(['<b>' + 'a'.repeat(30) + '\n\n</b>', 'b'.repeat(30)])
})

test('plainTextWithLinks decodes entities and preserves unknown tags', () => {
  const html = '<b>' + '&amp;'.repeat(1_000) + '<div>'
  expect(plainTextWithLinks(html)).toBe('&'.repeat(1_000) + '<div>')
})

test('local Markdown links keep their label and escaped path without downgrading surrounding HTML', () => {
  const html = markdownToTelegramHtml('**See** [Runbook](file:///tmp/runbook.md) [Local](/tmp/a&b.ts:21) [Docs](https://example.org)')
  expect(html).toBe('<b>See</b> Runbook (<code>file:///tmp/runbook.md</code>) Local (<code>/tmp/a&amp;b.ts:21</code>) <a href="https://example.org">Docs</a>')
  expect(hasBalancedTags(html)).toBe(true)
})

test('local Markdown paths preserve backticks, asterisks and underscores as literal text', () => {
  const html = markdownToTelegramHtml('[`Open`](/tmp/`draft`/*plan*/_v2_.md) `[example](/tmp/file)`')
  expect(html).toBe('<code>Open</code> (<code>/tmp/`draft`/*plan*/_v2_.md</code>) <code>[example](/tmp/file)</code>')
  expect(hasBalancedTags(html)).toBe(true)
})

test('plainTextWithLinks appends the destination to the link label', () => {
  const html = 'See <a href="file:///tmp/runbook.md">Open runbook</a> now'
  expect(plainTextWithLinks(html)).toBe('See Open runbook (file:///tmp/runbook.md) now')
})

test('plainTextWithLinks includes only destinations that fit the budget', () => {
  const prefix = 'x'.repeat(4_000)
  const html = prefix + '<a href="file:///a">a</a><a href="file:///' + 'b'.repeat(88) + '">b</a>'
  expect(plainTextWithLinks(html, 4096)).toBe(prefix + 'a (file:///a)b')
  expect(plainTextWithLinks(html, 4002)).toBe(prefix + 'ab')
})

test('a preformatted block keeps every whitespace character across parts', () => {
  const html = '<pre>start\n' + ' '.repeat(4_000) + '\nend</pre>'
  const parts = splitMessage(html)
  expect(parts.length).toBeGreaterThan(1)
  for (const part of parts) {
    expect(hasBalancedTags(part)).toBe(true)
    expect(visibleText(part).length).toBeLessThanOrEqual(4000)
    // Telegram refuses a message that shows only whitespace.
    expect(visibleText(part).trim().length).toBeGreaterThan(0)
  }
  expect(parts.map(visibleText).join('')).toBe(visibleText(html))
})

test('an unpartitionable preformatted span signals document fallback', () => {
  const html = '<pre>start\n' + ' '.repeat(8_100) + '\nend</pre>'
  expect(() => splitMessage(html)).toThrow('Preformatted whitespace requires a document')
})

test('790 preformatted words followed by 5000 spaces fit in Telegram text parts', () => {
  const words = Array(790).fill('word').join(' ')
  expectSafeParts('<pre>' + words + ' '.repeat(5000) + '</pre>', 4000)
})
