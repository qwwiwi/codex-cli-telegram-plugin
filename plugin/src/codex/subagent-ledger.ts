// Single session S3b: the main thread's subagents and their finished turns, persisted next to the thread state.
//
// A subagent that finishes while a main-thread turn runs puts its result into the parent's mailbox; the running
// turn reads it only at its next model request, so a child that ends during the parent's final request is never
// read. Its completion is kept here and turned into a wake when the parent turn ends (one more restricted
// main-thread turn; Codex answers NO_REPLY when it already reported the result). The ledger also survives a
// bridge restart: pending completions are woken at startup and known children are reconciled from Codex.

import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'

import type { SubagentFinished } from './subagent-wake.js'

const LIMIT = 128

const FinishedSchema = z.object({
  threadId: z.string().min(1).max(200),
  turnId: z.string().min(1).max(200).optional(),
  path: z.string().min(1).max(500).optional(),
  status: z.enum(['completed', 'failed']),
})

const ChildSchema = z.object({
  path: z.string().min(1).max(500).optional(),
  /** The last child turn already reported (woken or queued), so a restart never wakes it twice. */
  reported: z.string().min(1).max(200).optional(),
})

const LedgerSchema = z.object({
  thread: z.string().min(1).max(200),
  children: z.record(z.string(), ChildSchema),
  pending: z.array(FinishedSchema).max(LIMIT),
})

export type LedgerChild = z.infer<typeof ChildSchema>
type Ledger = z.infer<typeof LedgerSchema>

/** The ledger file beside the saved main thread (session stateFile). */
export function subagentLedgerPath(stateFile: string): string {
  return join(dirname(stateFile), 'codex-subagents.json')
}

export class SubagentLedger {
  private state: Ledger | undefined

  /** @param file Absent: kept in memory only (tests, a session without a state directory). */
  constructor(private readonly file: string | undefined, private readonly onError: (message: string) => void = () => {}) {
    if (!file) return
    try {
      const saved: unknown = JSON.parse(readFileSync(file, 'utf8'))
      if (saved === null) return
      const parsed = LedgerSchema.safeParse(saved)
      if (parsed.success) this.state = parsed.data
      else onError('The saved subagent ledger is damaged; starting empty')
    } catch (error) {
      if ((error as { code?: unknown }).code !== 'ENOENT') onError('Could not read the subagent ledger')
    }
  }

  /** The children of this main thread; another thread's ledger reads as empty. */
  children(thread: string): ReadonlyMap<string, LedgerChild> {
    return new Map(this.state?.thread === thread ? Object.entries(this.state.children) : [])
  }

  has(thread: string, child: string): boolean {
    return this.state?.thread === thread && Object.hasOwn(this.state.children, child)
  }

  remember(thread: string, child: string, path: string | undefined): void {
    const current = this.forThread(thread)
    const known = Object.hasOwn(current.children, child) ? current.children[child] : undefined
    const children = { ...current.children }
    if (!known && Object.keys(children).length >= LIMIT) {
      // Full: the oldest child whose last turn was already reported makes room; one still running never does.
      const evict = Object.keys(children).find(id => children[id]!.reported !== undefined)
      if (evict === undefined) return
      delete children[evict]
    }
    const entry: LedgerChild = { ...known, ...(path ? { path } : {}) }
    this.save({ ...current, children: { ...children, [child]: entry } })
  }

  /** The child turn is reported (a wake queued or kept pending); false when it already was. */
  markReported(thread: string, child: string, turnId: string | undefined): boolean {
    const current = this.forThread(thread)
    const known = Object.hasOwn(current.children, child) ? current.children[child] : undefined
    if (turnId !== undefined && known?.reported === turnId) return false
    if (turnId === undefined || !known) return true
    this.save({ ...current, children: { ...current.children, [child]: { ...known, reported: turnId } } })
    return true
  }

  forget(thread: string, child: string): void {
    if (!this.has(thread, child) || !this.state) return
    const children = { ...this.state.children }
    delete children[child]
    this.save({ ...this.state, children })
  }

  /** A finished child turn not yet woken. False when the ledger is full and could not keep it. */
  addPending(thread: string, event: SubagentFinished): boolean {
    const current = this.forThread(thread)
    if (current.pending.some(item => item.threadId === event.threadId && item.turnId === event.turnId)) return true
    if (current.pending.length >= LIMIT) return false
    this.save({ ...current, pending: [...current.pending, FinishedSchema.parse(event)] })
    return true
  }

  /**
   * Every pending completion of this main thread, left in the ledger: each is removed (removePending) only once the
   * bridge's inbox durably took its wake, so a crash in between wakes it again (the inbox drops the repeat by id).
   */
  pendingOf(thread: string): SubagentFinished[] {
    if (this.state?.thread !== thread) return []
    return this.state.pending.map(item => ({ threadId: item.threadId, status: item.status,
      ...(item.turnId === undefined ? {} : { turnId: item.turnId }), ...(item.path === undefined ? {} : { path: item.path }) }))
  }

  removePending(thread: string, event: SubagentFinished): void {
    if (this.state?.thread !== thread) return
    const pending = this.state.pending.filter(item => item.threadId !== event.threadId || item.turnId !== event.turnId)
    if (pending.length !== this.state.pending.length) this.save({ ...this.state, pending })
  }

  /** /stop or a change of the main thread: nothing of the old work wakes anything. */
  clear(): void {
    if (!this.state) return
    this.state = undefined
    this.write(undefined)
  }

  private forThread(thread: string): Ledger {
    return this.state?.thread === thread ? this.state : { thread, children: {}, pending: [] }
  }

  private save(state: Ledger): void {
    this.state = state
    this.write(state)
  }

  private write(state: Ledger | undefined): void {
    if (!this.file) return
    try {
      const temp = this.file + '.' + randomUUID() + '.tmp'
      writeFileSync(temp, JSON.stringify(state ?? null) + '\n', { mode: 0o600, flag: 'wx' })
      renameSync(temp, this.file)
    } catch { this.onError('Could not save the subagent ledger') }
  }
}
