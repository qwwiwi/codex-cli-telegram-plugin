import { expect, test } from 'bun:test'
import { SideDeliveries, sideEndNotice } from '../../src/codex/side-delivery.js'

const key = (thread: string, turn: string, call: string): string => JSON.stringify([thread, turn, call])
const result = (success: boolean, body: Record<string, unknown>) =>
  ({ success, contentItems: [{ type: 'inputText' as const, text: JSON.stringify(body) }] })

test('[R83] a side turn that only reacted and sent a component fallback ends silently, not with «не вернул ответ»', () => {
  const deliveries = new SideDeliveries()
  const before = deliveries.count('side-1')
  deliveries.record(key('side-1', 'turn-1', 'call-1'), result(true, { action: 'react', ok: true, message_ids: [] }))
  // A send_component whose widget fell back to text.
  deliveries.record(key('side-1', 'turn-1', 'call-2'),
    result(true, { tool: 'send_component', ok: true, message_ids: [42], delivery: 'text' }))
  const delivered = deliveries.count('side-1') - before
  expect(delivered).toBe(2)
  expect(sideEndNotice('completed', delivered)).toBeUndefined()
})

test('[R84] a side turn that completed with no text and delivered nothing still gets «не вернул ответ»', () => {
  const deliveries = new SideDeliveries()
  // Reads, schemas, refusals and other threads' sends do not count for this thread.
  deliveries.record(key('side-1', 'turn-1', 'call-1'), result(true, { action: 'download', ok: true, message_ids: [] }))
  deliveries.record(key('side-1', 'turn-1', 'call-2'), result(true, { tool: 'component_schema', ok: true, message_ids: [] }))
  deliveries.record(key('side-1', 'turn-1', 'call-3'), result(false, { action: 'reply', ok: false, message_ids: [] }))
  deliveries.record(key('side-2', 'turn-2', 'call-4'), result(true, { action: 'reply', ok: true, message_ids: [7] }))
  deliveries.record('not json', result(true, { action: 'reply', ok: true, message_ids: [8] }))
  expect(deliveries.count('side-1')).toBe(0)
  expect(sideEndNotice('completed', 0)).toBe('Параллельный поток не вернул ответ. Отправь сообщение ещё раз.')
  expect(sideEndNotice('interrupted', 0)).toBe('Параллельная задача остановлена.')
  expect(sideEndNotice('failed', 3)).toBe('Параллельный поток не вернул ответ. Отправь сообщение ещё раз.')
})
