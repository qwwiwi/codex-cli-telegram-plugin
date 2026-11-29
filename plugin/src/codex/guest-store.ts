// Every thread a forward discussion ever ran on (958 item 3). A guest thread stays a guest for good,
// so the list only grows: it lives in its own append-only file, one thread ID per line, and an
// in-memory Set. Adding a guest costs one short append; the inbox file never carries the list.

import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'

export const GUEST_STORE_FILE = 'codex-guests.log'
// The thread IDs the thread-role endpoint and the root relay accept are at most 128 characters.
const THREAD_ID = /^\S{1,128}$/u

export function isGuestThreadId(id: unknown): id is string {
  return typeof id === 'string' && THREAD_ID.test(id)
}

export class GuestStore {
  private readonly ids = new Set<string>()
  private readonly path: string
  // The file ends in a torn line: the next append starts on a fresh line so it cannot extend it.
  private torn: boolean

  /** Reads the store; a missing file is empty, any other read error throws (no silent loss of guests). */
  constructor(private readonly root: string) {
    this.path = join(root, GUEST_STORE_FILE)
    let text = ''
    try {
      text = readFileSync(this.path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    // A torn last line (a crash mid-append) is a prefix of an ID whose turn never started; it is harmless.
    this.torn = text.length > 0 && !text.endsWith('\n')
    for (const line of text.split('\n')) if (isGuestThreadId(line)) this.ids.add(line)
  }

  has(threadId: string): boolean {
    return this.ids.has(threadId)
  }

  get size(): number {
    return this.ids.size
  }

  list(): string[] {
    return [...this.ids]
  }

  /** Persists the new IDs (one fsync'd append) before they count; throws on an ID that cannot be stored. */
  add(threadIds: Iterable<string>): void {
    const fresh = [...new Set(threadIds)].filter(id => !this.ids.has(id))
    if (!fresh.length) return
    if (fresh.some(id => !isGuestThreadId(id))) throw new Error('Invalid guest thread ID')
    mkdirSync(this.root, { recursive: true, mode: 0o700 })
    const fd = openSync(this.path, 'a', 0o600)
    try {
      writeSync(fd, (this.torn ? '\n' : '') + fresh.join('\n') + '\n')
      fsyncSync(fd)
      this.torn = false
    } finally {
      closeSync(fd)
    }
    for (const id of fresh) this.ids.add(id)
  }
}
