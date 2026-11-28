import type { Bot } from 'grammy'
import type { AccessRole } from '../access/store.js'
import type { TelegramApi } from '../channel/tools.js'
import { renderUntrustedMetadata, REPLY_BODY_MAX } from '../prompt/build.js'
import { GuestQueryRegistry } from '../telegram/guest-queries.js'
import { object } from './rpc.js'
import type { PublicLane } from './public-lane.js'

interface GuestIntakeDeps {
  lane: Pick<PublicLane, 'receive'>
  authorized: (id: string) => boolean
  ready: () => boolean
  warn: (message: string) => void
  answerGuestQuery: TelegramApi['answerGuestQuery']
}

export function canSummonGuest(id: string, ownerId: string, roleOf: (id: string) => AccessRole | undefined): boolean {
  return id === ownerId || roleOf(id) === 'member'
}

function messageText(message: Record<string, unknown>): string {
  const text = message.text ?? message.caption
  return typeof text === 'string' ? text.trim() : ''
}

export function registerGuestIntake(bot: Bot, deps: GuestIntakeDeps): void {
  const queries = new GuestQueryRegistry()
  bot.on('guest_message', ctx => {
    const message = object(ctx.update.guest_message)
    const sender = object(message.from)
    const id = sender.id
    // Telegram authenticates ‘from’. guest_bot_caller_user describes an outgoing guest bot reply.
    if (message.sender_chat !== undefined || sender.is_bot !== false ||
        typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return
    const userId = String(id)
    const queryId = message.guest_query_id
    if (typeof queryId !== 'string' || !queryId.trim() || !deps.authorized(userId) || !deps.ready()) return
    const text = messageText(message)
    if (!text) return
    const chatId = object(message.chat).id
    const messageId = message.message_id
    if (typeof chatId !== 'number' || !Number.isSafeInteger(chatId) ||
        typeof messageId !== 'number' || !Number.isSafeInteger(messageId)) return

    const quoted = messageText(object(message.quote)) || messageText(object(message.reply_to_message))
    const content = renderUntrustedMetadata('telegram_guest', { text }, true)
    const prompt = quoted ? content + '\n\n' +
      renderUntrustedMetadata('telegram_reply', { body: quoted.slice(0, REPLY_BODY_MAX) }, true) : content
    if (!queries.register({ guestQueryId: queryId, callerUserId: userId, messageText: '' }, true)) return

    const result = deps.lane.receive({
      chatKey: 'guest_' + userId, chatId, chatType: 'guest', replyTo: messageId,
      role: 'guest', userId, text: prompt,
      guestQuery: async (answer, signal) => {
        if (signal.aborted || !deps.authorized(userId) || !deps.ready() || queries.claim(queryId).kind !== 'ok') return
        try {
          await deps.answerGuestQuery(queryId, answer, { signal })
          queries.confirm(queryId)
        } catch {
          // Delivery may already have happened. Keep the claim and never retry from the handler.
          if (!signal.aborted) deps.warn('Could not confirm Telegram guest query delivery')
        }
      },
    })
    if (result === 'full') deps.warn('Telegram guest query dropped because the sender queue is full')
  })
}
