import type { BrainOrigin, InputKind } from '../../../codex-brain/src/contract.js'

interface MessageOrigin {
  message_id: number
  from?: { id: number; is_bot?: boolean } | undefined
  chat: { type: string; id: number }
  text?: string | undefined
  entities?: readonly { type: string }[] | undefined
  caption_entities?: readonly { type: string }[] | undefined
  voice?: unknown
  forward_origin?: unknown
  reply_to_message?: unknown
  quote?: unknown
  external_reply?: unknown
  is_automatic_forward?: boolean | undefined
  sender_chat?: unknown
  via_bot?: unknown
  sender_business_bot?: unknown
  business_connection_id?: string | undefined
  message_thread_id?: number | undefined
}

interface OriginOptions {
  agent?: boolean
  side?: boolean
  guest?: boolean
  continuation?: boolean
  confirmedVoice?: string | undefined
}

export function isOwnerPrivateChat(owner: number, from: MessageOrigin['from'], chat: MessageOrigin['chat'] | undefined): boolean {
  return from?.id === owner && !from.is_bot && chat?.type === 'private' && chat.id === owner
}

export function hasQuotedOrigin(message: MessageOrigin): boolean {
  return !!(message.forward_origin || message.is_automatic_forward ||
    message.reply_to_message || message.quote || message.external_reply ||
    [...(message.entities ?? []), ...(message.caption_entities ?? [])]
      .some(entity => entity.type === 'blockquote' || entity.type === 'expandable_blockquote'))
}

export function classifyBrainOrigin(message: MessageOrigin, owner: number, options: OriginOptions = {}):
  { origin: BrainOrigin; inputKind: InputKind } {
  const forwarded = hasQuotedOrigin(message)
  const inputKind = forwarded ? 'forward' : message.voice ? 'voice' : message.text?.trim() ? 'text' : 'media'
  if (options.continuation || message.message_id <= 0 && !options.agent) return { origin: 'continuation', inputKind }
  if (options.agent || options.side || options.guest || !isOwnerPrivateChat(owner, message.from, message.chat) ||
      message.sender_chat || message.via_bot || message.sender_business_bot || message.business_connection_id ||
      message.message_thread_id !== undefined) return { origin: 'agent', inputKind }
  const direct = inputKind === 'voice' ? options.confirmedVoice?.trim() : inputKind === 'text' && message.text?.trim()
  return { origin: direct ? 'owner-direct' : 'owner-forward', inputKind }
}

export function hasMemoryCue(text: string): boolean {
  return /(?:^|[^\p{L}])(?:запомни|поправка|не надо|неправильно|я же просил[аи]?|remember|correction)(?![\p{L}])/iu.test(text)
}
