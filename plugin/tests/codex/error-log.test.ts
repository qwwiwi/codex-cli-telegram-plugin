import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'

import { collectDoctorReport, DoctorCommand } from '../../src/codex/doctor-command.js'
import { errorDetail, ErrorJournal, errorLogDays } from '../../src/codex/error-log.js'
import { createLogger } from '../../src/log.js'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function stateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'krot-errors-'))
  dirs.push(dir)
  return dir
}

const day = 24 * 60 * 60 * 1000
const noon = Date.parse('2026-11-26T12:00:00Z')
const token = '123456789:' + 'A'.repeat(35)
const lines = (file: string): Array<Record<string, unknown>> =>
  readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)

function capture(): { stream: Writable; text: () => string } {
  let out = ''
  const stream = new Writable({ write(chunk, _encoding, done) { out += String(chunk); done() } })
  return { stream, text: () => out }
}

test('[R86] a swallowed side-turn error is logged at warn with its detail and appended to the daily error journal', () => {
  const dir = stateDir()
  const journal = new ErrorJournal({ dir, now: () => noon })
  const journalStream = capture()
  const log = createLogger('krot-codex', { stream: journalStream.stream, sink: (level, area, message, context) =>
    journal.record(level, area, message, context) })
  const failure = Object.assign(new Error('Codex App Server closed the connection'), { code: 'ECONNRESET' })
  log.warn('Could not finish a parallel Codex turn', { area: 'side-turn', error: errorDetail(failure), threadId: 'thr-1', messageId: 42 })
  log.info('Codex side turn ended without text', { status: 'completed', delivered: 1 })
  // The journal keeps the same line, now with the error detail.
  expect(journalStream.text()).toContain('Could not finish a parallel Codex turn')
  expect(journalStream.text()).toContain('ECONNRESET')
  const file = join(dir, 'errors-2026-11-26.jsonl')
  const entries = lines(file)
  expect(entries).toHaveLength(1)
  expect(entries[0]).toEqual({
    ts: '2026-11-26T12:00:00.000Z', level: 'warn', area: 'side-turn', message: 'Could not finish a parallel Codex turn',
    error: { name: 'Error', code: 'ECONNRESET', description: 'Codex App Server closed the connection' },
    threadId: 'thr-1', messageId: 42,
  })
})

test('[R87] the error journal keeps daily files for KROT_ERROR_LOG_DAYS (default 14, at least 7) under a size cap', () => {
  expect(errorLogDays(undefined)).toBe(14)
  expect(errorLogDays('3')).toBe(7)
  expect(errorLogDays('30')).toBe(30)
  expect(errorLogDays('abc')).toBe(14)
  const dir = stateDir()
  // Files of 20, 9 and 3 days ago, and a file that is not part of the journal.
  for (const age of [20, 9, 3]) {
    const date = new Date(noon - age * day).toISOString().slice(0, 10)
    writeFileSync(join(dir, `errors-${date}.jsonl`), JSON.stringify({ ts: new Date(noon - age * day).toISOString(), level: 'warn',
      area: 'old', message: 'old ' + age }) + '\n')
  }
  writeFileSync(join(dir, 'other.jsonl'), 'keep\n')
  const journal = new ErrorJournal({ dir, days: 7, now: () => noon })
  journal.record('error', 'krot-codex', 'Codex turn failed', { status: 'failed' })
  expect(readdirSync(dir).sort()).toEqual(['errors-2026-11-23.jsonl', 'errors-2026-11-26.jsonl', 'other.jsonl'])

  // The size cap drops the oldest day first and never the current day.
  const capped = stateDir()
  writeFileSync(join(capped, 'errors-2026-11-24.jsonl'), 'x'.repeat(600) + '\n')
  writeFileSync(join(capped, 'errors-2026-11-25.jsonl'), 'x'.repeat(600) + '\n')
  const small = new ErrorJournal({ dir: capped, maxBytes: 1000, now: () => noon })
  small.record('warn', 'krot-codex', 'Telegram did not accept a widget')
  expect(readdirSync(capped).sort()).toEqual(['errors-2026-11-25.jsonl', 'errors-2026-11-26.jsonl'])
  for (let i = 0; i < 20; i++) small.record('warn', 'krot-codex', 'flood ' + i)
  expect(existsSync(join(capped, 'errors-2026-11-26.jsonl'))).toBe(true)
  expect(existsSync(join(capped, 'errors-2026-11-25.jsonl'))).toBe(false)
})

test('[R88] a token-shaped value is redacted in the error journal and payload fields never reach it', () => {
  const dir = stateDir()
  const journal = new ErrorJournal({ dir, secrets: ['webhook-secret-value'], now: () => noon })
  journal.record('warn', 'telegram', `Telegram refused ${token}`, {
    error: errorDetail(Object.assign(new Error(`401: Unauthorized bot${token} webhook-secret-value`), { error_code: 401 })),
    text: 'Тело сообщения владельца', html: '<main>payload</main>', env: { TELEGRAM_BOT_TOKEN: token },
  })
  const raw = readFileSync(join(dir, 'errors-2026-11-26.jsonl'), 'utf8')
  expect(raw).not.toContain(token)
  expect(raw).not.toContain('webhook-secret-value')
  expect(raw).not.toContain('Тело сообщения')
  expect(raw).not.toContain('payload')
  expect(raw).not.toContain('TELEGRAM_BOT_TOKEN')
  expect(lines(join(dir, 'errors-2026-11-26.jsonl'))[0]).toMatchObject({ level: 'warn', area: 'telegram', error: { code: 401 } })
})

test('[R89] /doctor shows the error counts for 24 hours and 7 days with the last 5 errors, and /doctor fix hands them over', async () => {
  const dir = stateDir()
  let clock = noon - 3 * day
  const journal = new ErrorJournal({ dir, now: () => clock })
  journal.record('warn', 'krot-codex', 'Old warning three days ago')
  clock = noon - 60_000
  for (let i = 1; i <= 6; i++) {
    journal.record('warn', 'krot-codex', `Could not deliver part ${i}`, { error: { name: 'Error', code: 400, description: `Bad Request ${token}` } })
  }
  clock = noon
  const summary = journal.recent()
  expect(summary.day).toBe(6)
  expect(summary.week).toBe(7)
  expect(summary.last).toHaveLength(5)
  const report = await collectDoctorReport({ repo: dir, env: {}, doctor: async () => [], codexVersion: async () => undefined,
    errors: () => journal.recent() })
  const sent: string[] = []
  const turns: string[] = []
  const command = new DoctorCommand({ collect: async () => report, send: async text => { sent.push(text) }, repo: dir, selfRestart: false, secrets: [] })
  await command.handle('', async () => undefined)
  const chat = sent.join('\n')
  expect(chat).toContain('за 24 ч: 6')
  expect(chat).toContain('за 7 дней: 7')
  expect(chat).toContain('Could not deliver part 6')
  expect(chat).toContain('Could not deliver part 2')
  expect(chat).not.toContain('Could not deliver part 1')
  expect(chat).not.toContain(token)
  expect(chat).toContain(join(dir, 'errors-YYYY-MM-DD.jsonl'))
  await command.handle('fix', async text => { turns.push(text) })
  expect(turns).toHaveLength(1)
  expect(turns[0]).toContain('Could not deliver part 6')
})
