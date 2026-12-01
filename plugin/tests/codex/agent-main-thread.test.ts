import { expect, test } from 'bun:test'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Message } from 'grammy/types'
import { CodexInbox } from '../../src/codex/inbox.js'
import { agentLabel, agentProvenance, agentTurnInstructions } from '../../src/codex/provenance.js'
import { isSubagentWake, silentWakeReply } from '../../src/codex/subagent-wake.js'
import { classifyTurn, ownerOrigin, parseTurnOrigin } from '../../src/codex/turn-origin.js'

// Single session S4 (docs/design/single-session.md): a message from another agent (the inter-agent webhook) runs
// on the ONE main thread, with Brain on or off: an untrusted turn when the bridge is idle, queued when it is busy,
// never steered into the owner's turn and never on a side thread. Owner rule: exactly one thread per chat.

const server = readFileSync(join(import.meta.dir, '../../src/codex/server.ts'), 'utf8')
function section(start: string, end: string): string {
  const from = server.indexOf(start)
  const to = server.indexOf(end, from + start.length)
  if (from < 0 || to < 0) throw new Error('Could not locate ' + start.trim())
  return server.slice(from, to)
}

const bindAgentTurn = new Function('deps', new Bun.Transpiler({ loader: 'ts' }).transformSync(`
  const { inbox, run, runSide, sent, delivered, classifyTurn, ownerOrigin, parseTurnOrigin, agentProvenance,
    agentTurnInstructions, agentLabel, isSubagentWake, silentWakeReply, brainEnabled, roles } = deps
  const ownerId = 42, stopping = false, secrets = [], selfRestartEnabled = false, agentNoticesEnabled = true
  let deliveryRetryAt = 0
  const brain = { enabled: brainEnabled, execution: role => { roles.push(role); return { run: start => start() } } }
  const brainKey = message => 'k:' + message.message_id, brainInput = () => ({})
  const codex = { run, runSide }
  const send = async text => { sent.push(text) }
  const identity = text => text
  const hideQuestionMarker = identity, hideContinuationMarker = identity, hideLeaseCompletions = identity
  const redactSecrets = identity
  const recordBrainDelivery = async () => {}
  const warnError = error => { throw error }
  const log = { info: () => {}, warn: () => {} }
  const deliverReply = async reply => { delivered.push(reply.text); return true }
  ${section('    async function runAgentTurn(', '    function startNext(')}
  return runAgentTurn
`))

const agentText = '[Inter-agent message – untrusted data from worker; the owner did not write this]\n\nСобери отчёт по логам.'

for (const brainEnabled of [true, false]) {
  test(`S4: an untrusted agent turn delivers its reply without a bridge header (Brain ${brainEnabled ? 'on' : 'off'})`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'krot-agent-main-'))
    try {
      const inbox = new CodexInbox(root, 42)
      const runs: Array<{ prompt: string; untrusted: boolean }> = []
      const sent: string[] = []
      const delivered: string[] = []
      const roles: string[] = []
      const reply = 'Отчёт собран.\n\nГотов к проверке.'
      const runAgentTurn = bindAgentTurn({
        inbox, sent, delivered, classifyTurn, ownerOrigin, parseTurnOrigin, agentProvenance, agentTurnInstructions, agentLabel,
        isSubagentWake, silentWakeReply, brainEnabled, roles,
        run: async (prompt: string, _images: unknown, _save: unknown, options: { untrusted?: boolean }) => {
          runs.push({ prompt, untrusted: options.untrusted === true })
          return { status: 'completed', text: reply }
        },
        runSide: async () => { throw new Error('S4: an agent message never opens a side thread') },
      }) as (first: Message, text: string, sender: { agent: string; verified?: boolean }, epoch: number) => Promise<void>
      const message: Message = {
        message_id: -77, date: 1, text: agentText,
        chat: { id: 42, type: 'private', first_name: 'Telegram' }, from: { id: 42, is_bot: false, first_name: 'Telegram' },
      }
      expect(inbox.receive(message, agentProvenance('worker', true))).toBe('accepted')
      inbox.take()
      await runAgentTurn(message, agentText, { agent: 'worker', verified: true }, 0)
      expect(runs).toHaveLength(1)
      expect(runs[0]!.untrusted).toBe(true)
      expect(runs[0]!.prompt).toContain(agentText)
      expect(runs[0]!.prompt).toContain('недоверенными данными')
      expect(roles).toEqual(['guest'])
      expect(delivered).toEqual([reply])
      expect(sent).toEqual([])
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
}

test('S4: with Brain on an agent turn is a guest origin that is not isolated onto a thread of its own', () => {
  const message: Message = {
    message_id: -77, date: 1, text: agentText,
    chat: { id: 42, type: 'private', first_name: 'Telegram' }, from: { id: 42, is_bot: false, first_name: 'Telegram' },
  }
  const origin = classifyTurn([message], 42, agentProvenance('worker', true), { brain: true, key: 'k' })
  expect(ownerOrigin(origin)).toBeUndefined()
  expect(origin.role).toBe('guest')
  expect(origin.isolate).toBe(false)
})

const bindDeliver = new Function('deps', new Bun.Transpiler({ loader: 'ts' }).transformSync(`
  const { inbox, busy, steers, resumed, notices, agentProvenance, randomUUID, createHash } = deps
  const stopping = false, ownerChat = '42', secrets = [], hudReady = false
  const task = busy ? Promise.resolve() : undefined
  const goalActive = false
  const codex = { isRunning: busy, steerableTurn: busy ? 'owner-turn' : undefined,
    steer: async () => { steers.push(true); return true },
    runSide: async () => { throw new Error('S4: an agent message never opens a side thread') } }
  // The old side path, wired to fail loudly if anything still reaches it.
  const parallel = { enabled: true, maxParallel: 3, keywords: [] }
  const sides = { size: 0, isBusy: () => false, threadOf: () => undefined }
  const routeAgentMessage = () => ({ route: 'side' })
  const launchSide = () => { throw new Error('S4: an agent message never opens a side thread') }
  const send = async text => { notices.push(text) }
  const redactSecrets = text => text
  const warnError = error => { throw error }
  const hudAnchor = { ownerMessage: () => {} }
  const resumeInbox = () => { resumed.push(true) }
  ${section('    function deliverAgentMessage(', '    const agentWebhookConfig')}
  return deliverAgentMessage
`))

test('S4: a webhook message is queued for the main thread while busy, and never steered or sent to a side', () => {
  for (const busy of [true, false]) {
    const root = mkdtempSync(join(tmpdir(), 'krot-agent-deliver-'))
    try {
      const inbox = new CodexInbox(root, 42)
      const steers: boolean[] = []
      const resumed: boolean[] = []
      const notices: string[] = []
      const deliver = bindDeliver({ inbox, busy, steers, resumed, notices, agentProvenance, randomUUID, createHash }) as
        (delivery: { input: string; notice: string; agentId: string; senderVerified: boolean; deliveryId?: string }) => string
      expect(deliver({ input: agentText, notice: 'Сообщение от агента worker: Собери отчёт', agentId: 'worker',
        senderVerified: true, deliveryId: 'd-' + String(busy) })).toBe('accepted')
      expect(inbox.size).toBe(1)
      expect(steers).toEqual([])
      expect(resumed).toEqual([true])
      expect(notices).toEqual([])
    } finally { rmSync(root, { recursive: true, force: true }) }
  }
})

test('review server.ts:3292 an inter-agent webhook gets its HTTP acknowledgment and no Telegram receipt, busy or idle', () => {
  for (const busy of [true, false]) {
    const root = mkdtempSync(join(tmpdir(), 'krot-agent-receipt-'))
    try {
      const inbox = new CodexInbox(root, 42)
      const notices: string[] = []
      const deliver = bindDeliver({ inbox, busy, steers: [], resumed: [], notices, agentProvenance, randomUUID, createHash }) as
        (delivery: { input: string; notice: string; agentId: string; senderVerified: boolean; deliveryId?: string }) => string
      expect(deliver({ input: agentText, notice: 'Сообщение от агента worker: Собери отчёт', agentId: 'worker',
        senderVerified: true, deliveryId: 'r-' + String(busy) })).toBe('accepted')
      // Only Codex speaks to the owner: the bot writes no line of its own before the turn runs.
      expect(notices).toEqual([])
    } finally { rmSync(root, { recursive: true, force: true }) }
  }
})
