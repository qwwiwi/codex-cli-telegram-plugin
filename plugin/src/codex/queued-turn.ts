// The queue side of the main thread's turn gate (docs/design/turn-roles.md 4.1): one admission rule fed by the
// gate, one requeue of a start the gate refused, one drain signal (the gate's admissible -> startNext), and a
// retry timer for the one refusal no admissible signal will follow (a gate record that could not be written).

import type { CodexInbox } from './inbox.js'
import { TurnRefusedError } from './session.js'

/** What the admission rule reads from the gate: busy (any phase but idle) or holding a goal. */
export function mainThreadBusy(codex: { readonly isRunning: boolean; readonly goalActive: boolean }): boolean {
  return codex.isRunning || codex.goalActive
}

/**
 * Retry delays for a start refused because its gate record could not be written (a full or read-only disk):
 * nothing was sent to Codex, the gate stays idle and sends no admissible signal, so the queue tries again on a timer.
 */
export class PersistBackoff {
  private failures = 0

  constructor(private readonly baseMs = 1000, private readonly maxMs = 60_000) {}

  /** The next delay: baseMs, doubling up to maxMs. */
  next(): number {
    const delay = Math.min(this.maxMs, this.baseMs * 2 ** Math.min(this.failures, 30))
    this.failures += 1
    return delay
  }

  /** A start went through: the next failure waits baseMs again. */
  reset(): void {
    this.failures = 0
  }
}

/**
 * Puts a refused start back at the head of the queue. A refused turn was never sent as turn/start, so its inbox
 * record has no turn id; anything else (another error, a turn Codex accepted) is not requeued. A gate record that
 * could not be written is requeued too: the owner's message is never dropped (the caller retries it on a timer).
 */
export function requeueRefused(inbox: CodexInbox, id: number, error: unknown): TurnRefusedError | undefined {
  return error instanceof TurnRefusedError && inbox.requeueUnstarted(id) ? error : undefined
}

/**
 * Runs one claimed inbox turn; a refused start goes back to the queue head without a notice. `retryInMs` is set
 * only for a record write failure: the caller starts the queue again after it.
 */
export async function runQueuedTurn<T>(inbox: CodexInbox, id: number, run: () => Promise<T>, backoff?: PersistBackoff):
  Promise<{ kind: 'done'; value: T } | { kind: 'held'; reason: TurnRefusedError['reason']; retryInMs?: number }> {
  try {
    const value = await run()
    backoff?.reset()
    return { kind: 'done', value }
  } catch (error) {
    const refused = requeueRefused(inbox, id, error)
    if (refused?.reason === 'persist') return { kind: 'held', reason: refused.reason, retryInMs: (backoff ?? new PersistBackoff()).next() }
    if (refused) return { kind: 'held', reason: refused.reason }
    throw error
  }
}
