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
  now?: () => number
}

export function canSummonGuest(id: string, ownerId: string, roleOf: (id: string) => AccessRole | undefined): boolean {
  return id === ownerId || roleOf(id) === 'member'
}

function messageText(message: Record<string, unknown>): string {
  const text = message.text ?? message.caption
  return typeof text === 'string' ? text.trim() : ''
}

const MAX_QUEUE_WAIT_MS = 120_000

export function registerGuestIntake(bot: Bot, deps: GuestIntakeDeps): void {
  const now = deps.now ?? Date.now
  const queries = new GuestQueryRegistry(undefined, now)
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

    const startBy = now() + MAX_QUEUE_WAIT_MS
    const result = deps.lane.receive({
      chatKey: 'guest_' + userId, chatId, chatType: 'guest', replyTo: messageId,
      role: 'guest', userId, text: prompt,
      guestQuery: {
        canStart: () => now() < startBy && (queries.remainingMs(queryId) ?? 0) > 0,
        async reply(answer, signal) {
          const remaining = queries.remainingMs(queryId) ?? 0
          if (signal.aborted || remaining <= 0 || !deps.authorized(userId) || !deps.ready() ||
              queries.claim(queryId).kind !== 'ok') return
          // The common limiter can wait before calling Telegram or after a 429.
          const deliverySignal = AbortSignal.any([signal, AbortSignal.timeout(remaining)])
          try {
            await deps.answerGuestQuery(queryId, answer, { signal: deliverySignal })
            queries.confirm(queryId)
          } catch {
            // Delivery may already have happened. Retain the claim until the query expires.
            if (!deliverySignal.aborted) deps.warn('Could not confirm Telegram guest query delivery')
          }
        },
      },
    })
    if (result !== 'accepted') queries.discardUnqueued(queryId)
    if (result === 'full') deps.warn('Telegram guest query dropped because the sender queue is full')
  })
}
