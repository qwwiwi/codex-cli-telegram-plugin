// The queue side of the main thread's turn gate (docs/design/turn-roles.md 4.1): one admission rule fed by the
// gate, one requeue of a start the gate refused, one drain signal (the gate's admissible -> startNext).

import type { CodexInbox } from './inbox.js'
import { TurnRefusedError } from './session.js'

/** What the admission rule reads from the gate: busy (any phase but idle) or holding a goal. */
export function mainThreadBusy(codex: { readonly isRunning: boolean; readonly goalActive: boolean }): boolean {
  return codex.isRunning || codex.goalActive
}

/**
 * Puts a refused start back at the head of the queue. A refused turn was never sent as turn/start, so its inbox
 * record has no turn id; anything else (another error, a turn Codex accepted) is not requeued. Nor is a gate
 * record that could not be written: that is a failure, not "not now", and a requeue would retry it at once.
 */
export function requeueRefused(inbox: CodexInbox, id: number, error: unknown): TurnRefusedError | undefined {
  return error instanceof TurnRefusedError && error.reason !== 'persist' && inbox.requeueUnstarted(id) ? error : undefined
}

/** Runs one claimed inbox turn; a refused start goes back to the queue head without a notice. */
export async function runQueuedTurn<T>(inbox: CodexInbox, id: number, run: () => Promise<T>):
  Promise<{ kind: 'done'; value: T } | { kind: 'held'; reason: TurnRefusedError['reason'] }> {
  try {
    return { kind: 'done', value: await run() }
  } catch (error) {
    const refused = requeueRefused(inbox, id, error)
    if (refused) return { kind: 'held', reason: refused.reason }
    throw error
  }
}
