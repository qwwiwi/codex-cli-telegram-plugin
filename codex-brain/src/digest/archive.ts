// Level 3 (spec §9, D8): journal days past retention move into `archive/<month>.tar.gz` with a
// `<month>.tar.gz.sha256` checksum (sha256sum format). A plain journal file is removed only after
// the new archive was read back and every entry matched, and only if the file did not change
// meanwhile. A day archived again (a late delivery appended to it later) becomes a new revision
// entry `<day>.r<k>.jsonl`; the earlier entries are never rewritten.
//
// Replacing an existing archive: the new one is written next to it, verified, and only then
// renamed over it; the checksum file is removed before the rename and rewritten after it, so a
// crash leaves either a matching checksum or none (a missing checksum is accepted when the gzip
// and tar structure read back cleanly, since gzip carries its own CRC).

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { gunzipSync, gzipSync } from 'node:zlib'

import { type Day, DaySchema, type Month } from '../contract.js'
import { writeFileAtomic } from '../store/atomic.js'
import { withLock } from '../store/lock.js'
import type { ScopePaths } from '../store/paths.js'
import { packTar, type TarFile, unpackTar } from './tar.js'

export type ArchiveEntry = TarFile

export class ArchiveError extends Error {
  constructor(readonly month: Month, message: string) {
    super(`archive ${month}: ${message}`)
    this.name = 'ArchiveError'
  }
}

export interface ArchiveHooks {
  /** Test seam: runs after the new archive is written and before it is read back. */
  beforeVerify?: (path: string) => void
}

export const sha256 = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex')

export const monthOf = (day: Day): Month => day.slice(0, 7)

export function archiveEntryName(day: Day, revision: number): string {
  return revision === 1 ? `${day}.jsonl` : `${day}.r${revision}.jsonl`
}

export function parseArchiveEntryName(name: string): { day: Day; revision: number } | null {
  const match = /^(\d{4}-\d{2}-\d{2})(?:\.r([2-9]|[1-9]\d+))?\.jsonl$/.exec(name)
  if (!match?.[1] || !DaySchema.safeParse(match[1]).success) return null
  return { day: match[1], revision: match[2] === undefined ? 1 : Number(match[2]) }
}

function checksumLine(month: Month, digest: string): string {
  return `${digest}  ${month}.tar.gz\n`
}

function decode(month: Month, bytes: Uint8Array): ArchiveEntry[] {
  try {
    return unpackTar(gunzipSync(bytes))
  } catch (error) {
    throw new ArchiveError(month, `cannot be read (${error instanceof Error ? error.message : String(error)})`)
  }
}

/**
 * Entries of `archive/<month>.tar.gz` in archive order; [] when there is none. Throws
 * `ArchiveError` when the checksum file does not match or the archive cannot be decoded.
 */
export function readArchive(paths: ScopePaths, month: Month): ArchiveEntry[] {
  const path = paths.archive(month)
  if (!existsSync(path)) return []
  const bytes = readFileSync(path)
  const checksumPath = paths.archiveChecksum(month)
  if (existsSync(checksumPath) && readFileSync(checksumPath, 'utf8') !== checksumLine(month, sha256(bytes))) {
    throw new ArchiveError(month, 'checksum does not match; left untouched for a manual check')
  }
  return decode(month, bytes)
}

/** Archive entries of one day, ordered by revision. */
export function dayEntries(entries: readonly ArchiveEntry[], day: Day): ArchiveEntry[] {
  return entries
    .map(entry => ({ entry, parsed: parseArchiveEntryName(entry.name) }))
    .filter(item => item.parsed?.day === day)
    .sort((a, b) => (a.parsed?.revision ?? 0) - (b.parsed?.revision ?? 0))
    .map(item => item.entry)
}

/**
 * Moves the plain journal files of `days` (all in `month`) into the month archive. Throws
 * `ArchiveError` and keeps every plain file when anything fails before the read-back passed.
 */
export async function archiveMonth(paths: ScopePaths, month: Month, days: readonly Day[], options: { hooks?: ArchiveHooks; lockTimeoutMs: number }): Promise<void> {
  const existing = readArchive(paths, month)
  const entries: ArchiveEntry[] = [...existing]
  const toRemove: { day: Day; hash: string }[] = []
  for (const day of days) {
    if (monthOf(day) !== month) throw new ArchiveError(month, `day ${day} belongs to another month`)
    const plain = paths.journal(day)
    if (!existsSync(plain)) continue
    const data = readFileSync(plain)
    const hash = sha256(data)
    const earlier = dayEntries(existing, day)
    toRemove.push({ day, hash })
    // Already archived with these exact bytes (a crash after the archive, before the removal).
    if (earlier.some(entry => sha256(entry.data) === hash)) continue
    const revision = Math.max(0, ...earlier.map(entry => parseArchiveEntryName(entry.name)?.revision ?? 0)) + 1
    entries.push({ name: archiveEntryName(day, revision), data })
  }
  if (toRemove.length === 0) return

  const target = paths.archive(month)
  if (entries.length > existing.length) {
    const staging = `${target}.new`
    writeFileAtomic(staging, gzipSync(packTar(entries)))
    try {
      options.hooks?.beforeVerify?.(staging)
      const written = readFileSync(staging)
      const back = decode(month, written)
      const same = back.length === entries.length && back.every((entry, i) => entry.name === entries[i]?.name && sha256(entry.data) === sha256(entries[i]?.data ?? new Uint8Array()))
      if (!same) throw new ArchiveError(month, 'read-back does not match the journal files')
      rmSync(paths.archiveChecksum(month), { force: true })
      renameSync(staging, target)
      writeFileAtomic(paths.archiveChecksum(month), checksumLine(month, sha256(written)))
    } catch (error) {
      rmSync(staging, { force: true })
      if (error instanceof ArchiveError) throw error
      throw new ArchiveError(month, error instanceof Error ? error.message : String(error))
    }
  }

  // Remove a plain file only if it still holds the archived bytes: a late append keeps it.
  await withLock(paths.lockDir, async () => {
    for (const { day, hash } of toRemove) {
      const plain = paths.journal(day)
      if (existsSync(plain) && sha256(readFileSync(plain)) === hash) rmSync(plain)
    }
  }, { timeoutMs: options.lockTimeoutMs })
}
