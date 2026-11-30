// Single session (docs/design/single-session.md, S2): one Codex thread per chat. While a turn runs, the
// owner's own message is steered into it (turn/steer with expectedTurnId) so the agent reads it at its next
// step; anything else waits silently in the inbox and runs as the next turn. No side thread, no bridge notice.

import type { Message } from 'grammy/types'

import { hasForeignReply } from './brain-origin.js'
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

/**
 * The messages of an owner steer without foreign reply data: a reply to a forwarded post, to another sender or
 * to another chat (external_reply, a quote without a target) keeps the owner's words and drops the embedded
 * target, its quote and preview, so foreign text never joins the owner's running turn under his role. A reply
 * to the owner's own message or the bot's own answer keeps its target.
 */
export function withoutForeignReply(messages: readonly Message[], ownerId: number, botId: number): Message[] {
  return messages.map(message => {
    if (!hasForeignReply(message, ownerId, false, botId)) return message
    const { reply_to_message: _target, quote: _quote, external_reply: _external, ...rest } = message
    return rest
  })
}
