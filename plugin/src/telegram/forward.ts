import type { TelegramForwardOrigin } from '../prompt/build.js'

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function optString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

const legacyFields = [
  'forward_from', 'forward_from_chat', 'forward_from_message_id', 'forward_signature', 'forward_sender_name', 'forward_date',
] as const

/** Keep malformed or future forward variants out of owner command and permission paths. */
export function isTelegramForward(message: unknown): boolean {
  return isPlainObject(message) && (message.forward_origin != null || message.is_automatic_forward === true ||
    legacyFields.some(field => message[field] != null))
}

function legacyOrigin(message: Record<string, unknown>): Record<string, unknown> | undefined {
  const date = message.forward_date
  if (message.forward_sender_name != null) {
    return { type: 'hidden_user', date, sender_user_name: message.forward_sender_name }
  }
  if (isPlainObject(message.forward_from_chat)) {
    const chat = message.forward_from_chat
    const author_signature = message.forward_signature
    return chat.type === 'channel'
      ? { type: 'channel', date, chat, author_signature, message_id: message.forward_from_message_id }
      : { type: 'chat', date, sender_chat: chat, author_signature }
  }
  if (message.forward_from != null) return { type: 'user', date, sender_user: message.forward_from }
  return undefined
}

/** The raw forward origin (modern, or rebuilt from legacy fields), unvalidated: a metadata projection reads each field. */
export function rawForwardOrigin(message: unknown): unknown {
  return isPlainObject(message) ? message.forward_origin ?? legacyOrigin(message) : undefined
}

/**
 * Pull `forward_origin` (Bot API 7.0 MessageOrigin) off an inbound message and
 * narrow it to the shape prompt/build.ts consumes.
 *
 * Why the unknown-cast + per-variant guard rather than a type assertion: the
 * field is attacker-shaped (any stranger's display name), Telegram keeps adding
 * origin variants, and an unrecognised shape must degrade to "no attribution"
 * instead of throwing and dead-lettering the owner's whole message.
 *
 * Until 2026-11-10 this was never read at all — forward_origin sat in
 * MESSAGE_ENVELOPE_KEYS and a forwarded voice note reached the agent
 * indistinguishable from the owner's own words.
 */
export function adaptForward(message: unknown): TelegramForwardOrigin | undefined {
  if (!isPlainObject(message)) return undefined
  const raw = message.forward_origin ?? legacyOrigin(message)
  if (!isPlainObject(raw)) return undefined
  const date = typeof raw.date === 'number' ? raw.date : 0

  switch (raw.type) {
    case 'user': {
      if (!isPlainObject(raw.sender_user)) return undefined
      const u = raw.sender_user
      if (typeof u.id !== 'number') return undefined
      return {
        type: 'user',
        date,
        sender_user: {
          id: u.id,
          is_bot: u.is_bot === true,
          ...(optString(u.first_name) !== undefined ? { first_name: optString(u.first_name)! } : {}),
          ...(optString(u.last_name) !== undefined ? { last_name: optString(u.last_name)! } : {}),
          ...(optString(u.username) !== undefined ? { username: optString(u.username)! } : {}),
        },
      }
    }
    case 'hidden_user': {
      const name = optString(raw.sender_user_name)
      return { type: 'hidden_user', date, ...(name !== undefined ? { sender_user_name: name } : {}) }
    }
    case 'chat': {
      if (!isPlainObject(raw.sender_chat)) return undefined
      const c = raw.sender_chat
      if (typeof c.id !== 'number') return undefined
      return {
        type: 'chat',
        date,
        sender_chat: {
          id: c.id,
          type: optString(c.type) ?? 'unknown',
          ...(optString(c.title) !== undefined ? { title: optString(c.title)! } : {}),
          ...(optString(c.username) !== undefined ? { username: optString(c.username)! } : {}),
        },
        ...(optString(raw.author_signature) !== undefined
          ? { author_signature: optString(raw.author_signature)! }
          : {}),
      }
    }
    case 'channel': {
      if (!isPlainObject(raw.chat)) return undefined
      const c = raw.chat
      if (typeof c.id !== 'number') return undefined
      return {
        type: 'channel',
        date,
        chat: {
          id: c.id,
          type: optString(c.type) ?? 'unknown',
          ...(optString(c.title) !== undefined ? { title: optString(c.title)! } : {}),
          ...(optString(c.username) !== undefined ? { username: optString(c.username)! } : {}),
        },
        ...(typeof raw.message_id === 'number' ? { message_id: raw.message_id } : {}),
        ...(optString(raw.author_signature) !== undefined
          ? { author_signature: optString(raw.author_signature)! }
          : {}),
      }
    }
    default:
      return undefined
  }
}
