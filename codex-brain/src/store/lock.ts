// Single-writer lock for one Brain scope, shared by every process that writes it (bridge, CLI,
// hooks). It is the file `<lockDir>/held`, created with O_EXCL and removed on release.
//
// Inside one process an async mutex queues callers first, so they do not spin on the file.
// A holder that died is detected by its pid (same host) or by age, and its lock is broken by
// renaming it aside; the rename is checked so that two breakers cannot remove a fresh lock.

import { randomBytes } from 'node:crypto'
import { closeSync, linkSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs'
import { join } from 'node:path'

import { lockFor } from '../../../plugin/src/memory/_mutex.js'
import { FILE_MODE } from './atomic.js'

export const LOCK_FILE = 'held'
/** Hook steps have a 2-second budget (slice plan K5), so waiting longer is pointless by default. */
export const LOCK_TIMEOUT_MS = 2000
/** A lock older than this is treated as abandoned even if its pid looks alive (pid reuse). */
export const LOCK_STALE_MS = 30_000

export interface LockOptions {
  timeoutMs?: number
  staleMs?: number
  pollMs?: number
}

export class LockTimeoutError extends Error {
  constructor(readonly lockDir: string, readonly waitedMs: number) {
    super(`brain store is locked: gave up after ${waitedMs} ms on ${lockDir}`)
    this.name = 'LockTimeoutError'
  }
}

interface Holder {
  pid: number
  acquired: string
}

function readHolder(path: string): { raw: string; holder: Holder | null } | null {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  try {
    const value: unknown = JSON.parse(raw)
    if (typeof value === 'object' && value !== null && 'pid' in value && 'acquired' in value
      && typeof value.pid === 'number' && typeof value.acquired === 'string') {
      return { raw, holder: { pid: value.pid, acquired: value.acquired } }
    }
  } catch { /* A half-written or foreign file counts as a holder with unknown state. */ }
  return { raw, holder: null }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function isStale(holder: Holder | null, staleMs: number, now: number): boolean {
  if (holder === null) return false
  const age = now - Date.parse(holder.acquired)
  if (!Number.isFinite(age) || age > staleMs) return true
  return holder.pid !== process.pid && !pidAlive(holder.pid)
}

// Returns the bytes written into the new lock file, or null when another holder has it.
function tryCreate(path: string): string | null {
  let fd: number
  try {
    fd = openSync(path, 'wx', FILE_MODE)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return null
    throw error
  }
  const raw = JSON.stringify({ pid: process.pid, acquired: new Date().toISOString() } satisfies Holder)
  try {
    writeSync(fd, raw)
  } finally {
    closeSync(fd)
  }
  return raw
}

// Moves a stale lock aside. If what was moved is not the lock judged stale (another process broke
// it and took a fresh one in between), the fresh lock is put back.
function breakStale(path: string, judgedRaw: string): void {
  const aside = `${path}.stale-${process.pid}-${randomBytes(4).toString('hex')}`
  try {
    renameSync(path, aside)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  const moved = readHolder(aside)
  if (moved !== null && moved.raw !== judgedRaw) {
    try {
      linkSync(aside, path)
    } catch { /* A newer lock exists already; the moved one is lost either way. */ }
  }
  rmSync(aside, { force: true })
}

async function acquire(path: string, lockDir: string, options: LockOptions): Promise<string> {
  const timeoutMs = options.timeoutMs ?? LOCK_TIMEOUT_MS
  const staleMs = options.staleMs ?? LOCK_STALE_MS
  const pollMs = options.pollMs ?? 10
  const started = Date.now()
  for (;;) {
    const mine = tryCreate(path)
    if (mine !== null) return mine
    const current = readHolder(path)
    if (current !== null && isStale(current.holder, staleMs, Date.now())) {
      breakStale(path, current.raw)
      continue
    }
    const waited = Date.now() - started
    if (waited >= timeoutMs) throw new LockTimeoutError(lockDir, waited)
    await Bun.sleep(Math.min(pollMs, timeoutMs - waited))
  }
}

/** Runs `fn` while holding the scope lock in `lockDir` (which must exist). */
export async function withLock<T>(lockDir: string, fn: () => Promise<T>, options: LockOptions = {}): Promise<T> {
  const path = join(lockDir, LOCK_FILE)
  return lockFor(path).run(async () => {
    const mine = await acquire(path, lockDir, options)
    try {
      return await fn()
    } finally {
      // Remove only our own lock: after an overlong hold another process may have broken it.
      if (readHolder(path)?.raw === mine) rmSync(path, { force: true })
    }
  })
}
