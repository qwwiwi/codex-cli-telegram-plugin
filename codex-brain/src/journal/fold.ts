// Level 0 reader (spec §5.3): `journal/<day>.jsonl` holds one line per status transition; the
// reader folds lines by `key` (the last value of each field wins) into one exchange per key.
//
// A line that does not parse (a torn append after a crash, a hand edit) is skipped: the store's
// `appendLine` puts it on a line of its own, so the lines around it stay intact.

import { existsSync, readdirSync, readFileSync } from 'node:fs'

import {
  type Day, DaySchema, type Exchange, ExchangeSchema, formatJournalRef, type JournalLine, JournalLineSchema,
  type JournalReader, type JournalRef, parseJournalRef,
} from '../contract.js'
import type { ScopePaths } from '../store/paths.js'

/** The valid journal lines of `text`, in file order; unparsable lines are skipped. */
export function parseJournalText(text: string): JournalLine[] {
  const lines: JournalLine[] = []
  for (const raw of text.split('\n')) {
    if (raw.trim() === '') continue
    let value: unknown
    try {
      value = JSON.parse(raw)
    } catch {
      continue
    }
    const parsed = JournalLineSchema.safeParse(value)
    if (parsed.success) lines.push(parsed.data)
  }
  return lines
}

/** Folds the lines of one day by key, in `n` order. The ref comes from the first line of a key. */
export function foldLines(day: Day, lines: readonly JournalLine[]): Exchange[] {
  const byKey = new Map<string, Exchange>()
  for (const line of lines) {
    const previous = byKey.get(line.key)
    const ref = previous?.ref ?? formatJournalRef(day, line.n)
    const n = previous?.n ?? line.n
    byKey.set(line.key, ExchangeSchema.parse({ ...previous, ...line, n, ref }))
  }
  return [...byKey.values()].sort((a, b) => a.n - b.n)
}

/** Journal order: day, then exchange number. */
export function compareRefs(a: JournalRef, b: JournalRef): number {
  const left = parseJournalRef(a)
  const right = parseJournalRef(b)
  if (left === null || right === null) throw new Error(`invalid journal ref ${left === null ? a : b}`)
  if (left.day !== right.day) return left.day < right.day ? -1 : 1
  return left.n - right.n
}

/** Raw lines of one day; [] when the day has no file. */
export function readDayLines(paths: ScopePaths, day: Day): JournalLine[] {
  const file = paths.journal(day)
  if (!existsSync(file)) return []
  return parseJournalText(readFileSync(file, 'utf8'))
}

export function foldDay(paths: ScopePaths, day: Day): Exchange[] {
  return foldLines(day, readDayLines(paths, day))
}

/** Days that have a journal file, ascending. */
export function journalDays(paths: ScopePaths): Day[] {
  if (!existsSync(paths.journalDir)) return []
  const days: Day[] = []
  for (const name of readdirSync(paths.journalDir)) {
    if (!name.endsWith('.jsonl')) continue
    const day = name.slice(0, -'.jsonl'.length)
    if (DaySchema.safeParse(day).success) days.push(day)
  }
  return days.sort()
}

/** Journal reader of one scope. Reads take no lock: every line is appended whole. */
export class FileJournalReader implements JournalReader {
  constructor(private readonly paths: ScopePaths) {}

  async fold(day: Day): Promise<Exchange[]> {
    return foldDay(this.paths, DaySchema.parse(day))
  }

  async tail(n: number): Promise<Exchange[]> {
    if (n <= 0) return []
    const out: Exchange[] = []
    const days = journalDays(this.paths)
    for (let i = days.length - 1; i >= 0 && out.length < n; i--) {
      const day = days[i]
      if (day !== undefined) out.unshift(...foldDay(this.paths, day))
    }
    return out.slice(-n)
  }

  async get(ref: JournalRef): Promise<Exchange | null> {
    const parsed = parseJournalRef(ref)
    if (parsed === null) return null
    return foldDay(this.paths, parsed.day).find(exchange => exchange.n === parsed.n) ?? null
  }

  async days(): Promise<Day[]> {
    return journalDays(this.paths)
  }
}
