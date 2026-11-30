import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentChatInstructions } from '../../src/codex/chat-actions.js'
import { followUpInstructions } from '../../src/codex/continuation.js'
import { loadConfig } from '../../../codex-hooks/src/config.js'
import { dispatch } from '../../../codex-hooks/src/dispatch.js'
import type { HookContext, Json } from '../../../codex-hooks/src/types.js'

// Single session: Codex runs UserPromptSubmit for every message the bridge steers into a running turn
// (core/src/hook_runtime.rs:709 in 0.172.0), with the running turn's turn_id. The prompt then is the steer
// text the bridge builds in server.ts steerClaimed: its framing, then the owner's words.

const BASE = loadConfig(join(tmpdir(), 'codex-hooks-no-such-config.json'), () => undefined, { CODEX_HOOKS_AGENT_ID: 'agent-a' })

let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'codex-hooks-steer-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

function steered(words: string): string {
  return [followUpInstructions, agentChatInstructions, words].join('\n\n')
}

async function submit(prompt: string): Promise<string> {
  const stateDir = join(root, 'state')
  mkdirSync(stateDir, { recursive: true })
  const ctx: HookContext = {
    event: 'UserPromptSubmit',
    // The same turn_id every time: a steer joins the running turn.
    input: { hook_event_name: 'UserPromptSubmit', session_id: 's1', turn_id: 'running-turn', cwd: join(root, 'repo'), prompt },
    config: BASE, home: root, codexHome: join(root, 'codex'), stateDir, now: () => 0,
    gbrain: undefined, gbrainOff: 'not in this test', log: () => undefined, run: () => ({ code: 1, stdout: '' }),
    workspace: join(root, 'ws'),
  }
  const out: Json = await dispatch(ctx)
  return JSON.stringify(out)
}

test('a steered short owner reply gets no nudge and no correction from the bridge framing', async () => {
  const out = await submit(steered('Ок, продолжай.'))
  expect(out).not.toContain('субагент')
  expect(out).not.toContain('learning/')
})

test('a steered multi-part task is nudged to v2 subagents without waiting in the main thread', async () => {
  const out = await submit(steered('Изучи и сравни три тарифа хостинга, потом напиши вывод.'))
  expect(out).toContain('spawn_agent')
  // v1 tool names do not exist on multi_agent_v2 (0.172.0 spec_plan.rs).
  expect(out).not.toContain('close_agent')
  expect(out).not.toMatch(/затем wait/u)
  // The dispatcher rule: the root turn never blocks on its children; the bridge wakes it when one finishes.
  expect(out).toContain('не жди')
  expect(out).toContain('wait_agent')
})

test('a steered correction still asks for the lesson, once per message', async () => {
  const out = await submit(steered('Нет, так не работает, я же просил отдельную ветку'))
  expect(out).toContain('learning/')
})
