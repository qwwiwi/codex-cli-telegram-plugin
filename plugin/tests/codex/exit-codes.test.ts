import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GrammyError } from 'grammy'

import { EXIT, exitCodeFor, recordFatal } from '../../src/codex/exit-codes.js'
import { PollerFatalError } from '../../src/telegram/poller.js'

const temporary: string[] = []
afterEach(() => { for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true }) })

test('exit codes: operator stop 0, crash 1, planned restart 75, fatal config 78', () => {
  expect(EXIT).toEqual({ stop: 0, crash: 1, restart: 75, fatalConfig: 78 })
})

test('every known startup configuration error exits 78', () => {
  for (const message of [
    'Run the Codex pilot as a dedicated non-root user',
    'The pilot requires exactly one owner and that owner’s private chat',
    'Set absolute TELEGRAM_STATE_DIR and TELEGRAM_WORKSPACE_ROOT and set TELEGRAM_EXPECTED_BOT_ID',
    'The Codex workspace must be a directory',
    'Telegram state must be outside the Codex workspace',
    'This private pilot ...',
    'A Codex proxy requires an absolute path and Telegram approval handling',
    'Configured Telegram token does not match the expected bot',
    'KROT_CODEX_SANDBOX=danger-full-access cannot be used with KROT_CODEX_PROXY',
  ]) expect(exitCodeFor(new Error(message)), message).toBe(78)
})

test('a token-lock conflict and 409 exhaustion exit 75', () => {
  expect(exitCodeFor(new Error('A bot already owns this state directory'))).toBe(75)
  expect(exitCodeFor(new PollerFatalError('conflict', '409 Conflict persisted', 8))).toBe(75)
})

test('a bad token never produces a restartable code', () => {
  const unauthorized = new GrammyError('Call to getMe failed', { ok: false, error_code: 401, description: 'Unauthorized' }, 'getMe', {})
  for (const error of [
    new PollerFatalError('unauthorized', '401 Unauthorized after 3 attempts', 3),
    unauthorized,
    new Error('telegram bot_id mismatch: token belongs to 1, config expects 2'),
    new Error('Configured Telegram token does not match the expected bot'),
  ]) {
    const code = exitCodeFor(error)
    expect(code).toBe(78)
    expect([1, 75]).not.toContain(code)
  }
})

test('an unknown error is a crash', () => {
  expect(exitCodeFor(new Error('ECONNRESET'))).toBe(1)
  expect(exitCodeFor('weird')).toBe(1)
})

test('recordFatal writes state/fatal.json and tries exactly one owner message', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'krotov-fatal-'))
  temporary.push(dir)
  const sent: string[] = []
  await recordFatal({ stateDir: dir, reason: 'The Codex workspace must be a directory', now: () => 1_700_000_000_000,
    send: async text => { sent.push(text) } })
  const saved = JSON.parse(readFileSync(join(dir, 'fatal.json'), 'utf8'))
  expect(saved).toEqual({ v: 1, at: new Date(1_700_000_000_000).toISOString(), reason: 'The Codex workspace must be a directory' })
  expect(sent).toHaveLength(1)
  expect(sent[0]).toContain('The Codex workspace must be a directory')
})

test('recordFatal survives a failed send and a missing state directory', async () => {
  let calls = 0
  await recordFatal({ stateDir: undefined, reason: 'x', send: async () => { calls++; throw new Error('offline') } })
  expect(calls).toBe(1)
  const dir = join(tmpdir(), 'krotov-fatal-missing-' + process.pid, 'nested')
  await recordFatal({ stateDir: dir, reason: 'x', send: async () => undefined })
  expect(existsSync(join(dir, 'fatal.json'))).toBe(false)
})
