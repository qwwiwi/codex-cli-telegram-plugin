// The persisted record of the main thread's turn gate (docs/design/turn-roles.md 3.2).
//
// Write-ahead: the record is written before the RPC that could make it true is sent, so a bridge that restarts
// in the middle of a turn still knows whose turn ran there (the owner's or foreign input's) and its id.

import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'

import type { GateRecord } from './thread-gate.js'

const RecordSchema = z.object({
  v: z.literal(1),
  thread: z.string().min(1).max(200),
  // Written by the per-turn mode switching of an earlier build; ignored, an old record still reads.
  mode: z.enum(['owner', 'restricted', 'unknown']).optional(),
  turn: z.object({
    role: z.enum(['owner', 'untrusted']),
    source: z.enum(['owner', 'forward', 'webhook', 'wake', 'goal', 'compact', 'pending-input', 'unknown']),
    id: z.string().min(1).max(200).optional(),
  }).optional(),
})

/** The record file beside the saved main thread (session stateFile), next to codex-subagents.json. */
export function threadGatePath(stateFile: string): string {
  return join(dirname(stateFile), 'codex-turn-gate.json')
}

export class ThreadGateStore {
  constructor(private readonly file: string) {}

  /** The record of `thread`; a missing, damaged or other-thread record reads as no turn. */
  read(thread: string): GateRecord {
    try {
      const parsed = RecordSchema.safeParse(JSON.parse(readFileSync(this.file, 'utf8')))
      if (parsed.success && parsed.data.thread === thread) {
        const { turn } = parsed.data
        return {
          v: 1, thread,
          ...(turn ? { turn: { role: turn.role, source: turn.source, ...(turn.id ? { id: turn.id } : {}) } } : {}),
        }
      }
    } catch {
      // Missing or unreadable: nothing is known about this thread.
    }
    return { v: 1, thread }
  }

  /** Atomic temp + rename, mode 0600. Throws when the record could not be written. */
  write(record: GateRecord): void {
    const temp = this.file + '.' + randomUUID() + '.tmp'
    writeFileSync(temp, JSON.stringify(record) + '\n', { mode: 0o600, flag: 'wx' })
    renameSync(temp, this.file)
  }

  delete(): void {
    rmSync(this.file, { force: true })
  }
}
