import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runHook } from '../../../codex-hooks/src/entry.js'
import type { Runner } from '../../../codex-hooks/src/types.js'

let home = ''
let server: ReturnType<typeof Bun.serve> | undefined
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'codex-hooks-entry-')) })
afterEach(() => { server?.stop(true); server = undefined; rmSync(home, { recursive: true, force: true }) })

const noProcess: Runner = () => ({ code: 1, stdout: '' })
const pre = (command: string) => JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's', turn_id: 't',
  cwd: home, tool_name: 'Bash', tool_input: { command } })

test('[R17] unreadable PreToolUse input fails closed', async () => {
  const out = JSON.parse(await runHook('PreToolUse', 'not json', {}, home, noProcess))
  expect(out.hookSpecificOutput.permissionDecision).toBe('deny')
  expect(await runHook('Stop', 'not json', {}, home, noProcess)).toBe('{}')
})

test('[R17] an unknown event is answered with an empty object and logged', async () => {
  expect(await runHook('Nope', '{}', {}, home, noProcess)).toBe('{}')
  expect(readFileSync(join(home, '.local', 'state', 'tyrande', 'hooks.log'), 'utf8')).toContain('unknown event Nope')
})

test('[R17] the config file switches a guard off end to end', async () => {
  expect(JSON.parse(await runHook('PreToolUse', pre('sudo ls'), {}, home, noProcess)).hookSpecificOutput.permissionDecision).toBe('deny')
  const config = join(home, 'hooks-config.json')
  writeFileSync(config, JSON.stringify({ enabled: { safety: false } }))
  expect(await runHook('PreToolUse', pre('sudo ls'), { TYRANDE_HOOKS_CONFIG: config }, home, noProcess)).toBe('{}')
})

test('[R17] gbrain is found through config.toml and the key file, and the key never reaches the output', async () => {
  const auth: Array<string | null> = []
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      auth.push(request.headers.get('authorization'))
      const body = await request.json() as { id?: number; method: string }
      if (body.id === undefined) return new Response(null, { status: 202 })
      const result = body.method === 'tools/call' ? { content: [{ type: 'text', text: 'оплата через ЮKassa' }] } : {}
      return Response.json({ jsonrpc: '2.0', id: body.id, result })
    },
  })
  mkdirSync(join(home, '.codex'))
  writeFileSync(join(home, '.codex', 'config.toml'), `[mcp_servers.gbrain]\nurl = "http://127.0.0.1:${server.port}/mcp"\n`)
  mkdirSync(join(home, '.secrets'))
  writeFileSync(join(home, '.secrets', 'gbrain.env'), 'GBRAIN_BEARER=key-from-file\n')
  const input = JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 's', turn_id: 't', cwd: home,
    prompt: 'Как мы подключали оплату?' })
  const out = await runHook('UserPromptSubmit', input, {}, home, noProcess)
  expect(out).toContain('ЮKassa')
  expect(out).not.toContain('key-from-file')
  expect(auth.every(value => value === 'Bearer key-from-file')).toBe(true)
  expect(existsSync(join(home, '.local', 'state', 'tyrande'))).toBe(true)
})
