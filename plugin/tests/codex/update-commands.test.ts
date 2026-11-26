import { expect, test } from 'bun:test'

import { isCodexUpdateRequest, UpdateCommands, type UpdateCommandDeps } from '../../src/codex/update-commands.js'

const plan = { kind: 'plan' as const, from: 'a'.repeat(40), to: 'b'.repeat(40), total: 2, commits: ['bbbbbbb Second', 'ccccccc First'] }
const codexPlan = { kind: 'newer' as const, installed: '0.47.0', latest: '0.48.0', changelog: '## 0.48.0\n- gpt-next', prefix: '/h/.npm' }

function harness(overrides: Partial<UpdateCommandDeps> = {}) {
  const sent: string[] = []
  const events: string[] = []
  const deps: UpdateCommandDeps = {
    send: async text => { sent.push(text); events.push('send') },
    busy: () => false,
    restart: (kind, ownerMessageId) => { events.push(`restart:${kind}:${ownerMessageId ?? '-'}`); return { ok: true } },
    selfUpdate: {
      check: async () => plan,
      apply: async () => { events.push('apply'); return { ok: true, from: plan.from, to: plan.to } },
      rollback: async () => ({ ok: true, from: plan.to, to: plan.from }),
    },
    codexUpdate: {
      check: async () => codexPlan,
      apply: async () => { events.push('codex-apply'); return { ok: true, from: '0.47.0', to: '0.48.0', models: ['gpt-5', 'gpt-next'] } },
    },
    ...overrides,
  }
  return { commands: new UpdateCommands(deps), sent, events }
}

test('[S6] /restart replies first, then restarts with the owner message as the intent', async () => {
  const h = harness()
  expect(await h.commands.handle('restart', '', 42)).toBe(true)
  expect(h.events).toEqual(['send', 'restart:restart:42'])
  expect(h.sent[0]).toContain('Перезапускаюсь')
})

test('[S6] a refused restart is explained and nothing restarts', async () => {
  const h = harness({ restart: () => ({ ok: false, reason: 'stale' }) })
  await h.commands.handle('restart', '', 42)
  expect(h.sent.at(-1)).toContain('уже вызывало перезапуск')
})

test('[S9] /update shows the commits to apply, applies them and restarts', async () => {
  const h = harness()
  await h.commands.handle('update', '', 7)
  expect(h.sent[0]).toContain('2')
  expect(h.sent[0]).toContain('Second')
  expect(h.sent[0]).toContain('First')
  expect(h.events).toEqual(['send', 'apply', 'send', 'restart:update:7'])
})

test('[S9] /update check only shows, /update waits for an idle bridge, a dirty tree refusal is passed on', async () => {
  const check = harness()
  await check.commands.handle('update', 'check', 7)
  expect(check.events).toEqual(['send'])
  expect(check.sent[0]).toContain('/update')
  const busy = harness({ busy: () => true })
  await busy.commands.handle('update', '', 7)
  expect(busy.events).toEqual(['send'])
  expect(busy.sent[0]).toContain('/stop')
  const dirty = harness({ selfUpdate: { ...harness().commands.deps.selfUpdate, check: async () => ({ kind: 'refused', reason: 'dirty', text: 'Не обновляюсь: изменения' }) } })
  await dirty.commands.handle('update', '', 7)
  expect(dirty.sent).toEqual(['Не обновляюсь: изменения'])
})

test('[S9] a failed apply reports the stage and does not restart', async () => {
  const h = harness({ selfUpdate: { ...harness().commands.deps.selfUpdate,
    apply: async () => ({ ok: false, stage: 'tsc', detail: 'TS2322', restored: true }) } })
  await h.commands.handle('update', '', 7)
  expect(h.events.some(event => event.startsWith('restart'))).toBe(false)
  expect(h.sent.at(-1)).toContain('TS2322')
  expect(h.sent.at(-1)).toContain('прежней версии')
})

test('[S9] /update rollback restores the previous commit and restarts', async () => {
  const h = harness()
  await h.commands.handle('update', 'rollback', 8)
  expect(h.events).toEqual(['send', 'restart:rollback:8'])
  expect(h.sent[0]).toContain('aaaaaaaaaaaa')
})

test('[S9c] /update codex shows installed vs latest and the changelog, updates and restarts so new models show', async () => {
  const h = harness()
  await h.commands.handle('update', 'codex', 9)
  expect(h.sent[0]).toContain('0.47.0')
  expect(h.sent[0]).toContain('0.48.0')
  expect(h.sent[0]).toContain('gpt-next')
  expect(h.events).toEqual(['send', 'codex-apply', 'send', 'restart:codex:9'])
  expect(h.sent[1]).toContain('gpt-next')
  expect(h.sent[1]).toContain('/cc')
})

test('[S9c] a Codex update that was rolled back does not restart; behind the root relay it is refused', async () => {
  const h = harness({ codexUpdate: { check: async () => codexPlan,
    apply: async () => ({ ok: false, stage: 'handshake', detail: 'no answer', restored: true }) } })
  await h.commands.handle('update', 'codex', 9)
  expect(h.events.some(event => event.startsWith('restart'))).toBe(false)
  expect(h.sent.at(-1)).toContain('0.47.0')
  const relay = harness({ codexUpdate: undefined })
  await relay.commands.handle('update', 'codex', 9)
  expect(relay.sent[0]).toContain('недоступно')
})

test('[S9c] «обнови кодекс» is a request to update Codex; other phrases are not', () => {
  for (const text of ['обнови кодекс', 'Обнови Codex', 'обнови кодекс!', 'update codex', 'обнови, пожалуйста, кодекс']) {
    expect(isCodexUpdateRequest(text)).toBe(true)
  }
  for (const text of ['не обновляй кодекс', 'обнови кодекс и сделай отчёт', 'обнови документацию', 'кодекс']) {
    expect(isCodexUpdateRequest(text)).toBe(false)
  }
})

test('[S9] /restart is refused while an update runs or while the new version is still on trial', async () => {
  let release: () => void = () => undefined
  const slow = harness({ selfUpdate: { ...harness().commands.deps.selfUpdate,
    apply: () => new Promise(resolve => { release = () => resolve({ ok: true, from: plan.from, to: plan.to }) }) } })
  const running = slow.commands.handle('update', '', 7)
  await new Promise(resolve => setTimeout(resolve, 0))
  await slow.commands.handle('restart', '', 8)
  expect(slow.events.filter(event => event.startsWith('restart'))).toEqual([])
  expect(slow.sent.at(-1)).toContain('обновление')
  release()
  await running
  expect(slow.events.filter(event => event.startsWith('restart'))).toEqual(['restart:update:7'])
  const trial = harness({ trialPending: () => true })
  await trial.commands.handle('restart', '', 9)
  expect(trial.events).toEqual(['send'])
  expect(trial.sent[0]).toContain('проверяется')
})
