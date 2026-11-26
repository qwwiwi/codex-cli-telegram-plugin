// File-backed `SummaryReader`: `recent-summary.md` and `digest/<day>.json` as S4 publishes them.
// Only validated content is returned; a broken line or file is skipped.

import { existsSync, readdirSync, readFileSync } from 'node:fs'

import { type Day, type Digest, DigestSchema, DaySchema, parseSummaryLine, type SummaryLine, type SummaryReader } from '../contract.js'
import type { ScopePaths } from '../store/paths.js'

/** Parsed lines of `recent-summary.md`, oldest first; invalid lines are skipped. */
export function readSummaryLines(path: string): SummaryLine[] {
  if (!existsSync(path)) return []
  const lines: SummaryLine[] = []
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    const line = parseSummaryLine(raw)
    if (line !== null) lines.push(line)
  }
  return lines
}

/** The published digest of `day`, or null when it is missing or invalid. */
export function readDigestMeta(paths: ScopePaths, day: Day): Digest | null {
  const path = paths.digestMeta(day)
  if (!existsSync(path)) return null
  try {
    const parsed = DigestSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')))
    return parsed.success && parsed.data.day === day ? parsed.data : null
  } catch {
    return null
  }
}

export class FileSummaryReader implements SummaryReader {
  constructor(private readonly paths: ScopePaths) {}

  async summary(): Promise<SummaryLine[]> {
    return readSummaryLines(this.paths.recentSummary)
  }

  async digest(day: Day): Promise<Digest | null> {
    return readDigestMeta(this.paths, day)
  }

  async digestDays(): Promise<Day[]> {
    if (!existsSync(this.paths.digestDir)) return []
    return readdirSync(this.paths.digestDir)
      .filter(name => name.endsWith('.json'))
      .map(name => name.slice(0, -'.json'.length))
      .filter(day => DaySchema.safeParse(day).success && readDigestMeta(this.paths, day) !== null)
      .sort()
  }
}
