import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Message } from 'grammy/types'

import { withoutForeignReply } from '../../src/codex/busy-routing.js'

// Bind the production steerClaimed (server.ts) with stubs, the way server-voice-stop.test.ts binds startNext.
const server = readFileSync(join(import.meta.dir, '../../src/codex/server.ts'), 'utf8')
const start = server.indexOf('    async function steerClaimed(')
const end = server.indexOf('    // Owner input only: Telegram updates', start)
if (start < 0 || end < 0) throw new Error('Could not locate steerClaimed in server.ts')
const bind = new Function('deps', new Bun.Transpiler({ loader: 'ts' }).transformSync(`
  const { chatContext, steer, withoutForeignReply } = deps
  const ownerId = 42, bot = { botInfo: { id: 7 } }, ownerProvenance = { origin: 'owner' }
  const stopping = false, stopEpoch = 0, selfRestartEnabled = false, proxy = false
  const followUpInstructions = '', agentChatInstructions = ''
  const prepareMessages = async messages => ({ kind: 'input', text: messages.map(m => m.text).join(' '), images: [] })
  const inbox = { uncertainFollowUp: { message_id: 1 }, sendingFollowUp: () => {}, finishFollowUp: () => {} }
  const classifyTurn = () => ({ origin: 'owner-direct', role: 'owner', isolate: false })
  const ownerOrigin = origin => origin
  const brain = { enabled: false }, brainKey = () => 'k'
  const codex = { steer }
  const log = { info: () => {} }, startNext = () => {}
  const ownerRequestedBridgeRestart = () => false, restartOwnerText = () => ''
  ${server.slice(start, end)}
  return steerClaimed
`))

test('R-sol-nb an owner steer builds its chat context from the sanitized batch', async () => {
  // The owner replies to a forwarded photo: its quote id (and the cached attachment) must not reach the turn.
  const forwardedPhoto = {
    message_id: 50, date: 1, chat: { id: 42, type: 'private', first_name: 'O' }, from: { id: 42, is_bot: false, first_name: 'O' },
    forward_origin: { type: 'hidden_user', date: 1, sender_user_name: 'Someone' },
    photo: [{ file_id: 'p', file_unique_id: 'p', width: 1, height: 1 }],
  }
  const reply = {
    message_id: 1, date: 2, text: 'Что на фото?', chat: { id: 42, type: 'private', first_name: 'O' },
    from: { id: 42, is_bot: false, first_name: 'O' }, reply_to_message: forwardedPhoto,
  } as unknown as Message
  const contexts: Message[][] = []
  const steered: string[] = []
  const steerClaimed = bind({
    withoutForeignReply,
    chatContext: (messages: Message[]) => {
      contexts.push(messages)
      return messages.map(message => message.reply_to_message ? 'цитата ' + message.reply_to_message.message_id : '').join('')
    },
    steer: async (text: string) => { steered.push(text); return true },
  }) as (messages: Message[], turnId: string) => Promise<void>
  await steerClaimed([reply], 'turn-1')
  expect(contexts).toEqual([withoutForeignReply([reply], 42, 7)])
  expect(contexts[0]![0]!.reply_to_message).toBeUndefined()
  expect(steered).toHaveLength(1)
  expect(steered[0]).not.toContain('50')
})
