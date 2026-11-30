// Single session (docs/design/single-session.md, S2): one Codex thread per chat. While a turn runs, the
// owner's own message is steered into it (turn/steer with expectedTurnId) so the agent reads it at its next
// step; anything else waits silently in the inbox and runs as the next turn. No side thread, no bridge notice.

import { ownerOrigin, type TurnOrigin } from './turn-origin.js'

export interface BusyInput {
  /** The running turn Codex accepts a steer for; undefined when idle, compacting or not started yet. */
  steerableTurn: string | undefined
  /** The message is (or carries) a forwarded post: a foreign origin that never joins an owner turn. */
  forwarded: boolean
  /** An album item: the album is steered once it is assembled (server.ts bufferAlbum). */
  album: boolean
  /** A chat action on a quoted message (edit): it runs as its own turn. */
  chatAction: boolean
  hasInput: boolean
  /** The inbox record of the running turn; undefined for a goal turn the bridge did not start (the owner's). */
  active: { origin: TurnOrigin | undefined } | undefined
}

/** True when the owner message joins the running turn; false leaves it to the queue (its own turn). */
export function steerWhileBusy(input: BusyInput): boolean {
  if (!input.steerableTurn || !input.hasInput || input.chatAction || input.album || input.forwarded) return false
  // A forward's or another agent's turn runs without the owner's permissions: his words wait for their own turn.
  return !input.active || ownerOrigin(input.active.origin) !== undefined
}
