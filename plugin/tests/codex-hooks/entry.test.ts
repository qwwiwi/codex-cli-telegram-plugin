import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

interface Seen { path: string; auth: string | null; tool: string | undefined }

// A fake gbrain that answers every MCP path it serves and records which path and key each request used.
function fakeGbrain(seen: Seen[]) {
  return Bun.serve({
    port: 0,
    async fetch(request) {
      const body = await request.json() as { id?: number; method: string; params?: { name?: string } }
      seen.push({ path: new URL(request.url).pathname, auth: request.headers.get('authorization'), tool: body.params?.name })
      if (body.id === undefined) return new Response(null, { status: 202 })
      const text = `${new URL(request.url).pathname}: оплата через ЮKassa`
      const result = body.method === 'tools/call' ? { content: [{ type: 'text', text }] } : {}
      return Response.json({ jsonrpc: '2.0', id: body.id, result })
    },
  })
}

const promptInput = () => JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 's', turn_id: 't', cwd: home,
  prompt: 'Как мы подключали оплату?' })

test('[R17] each gbrain tool goes to its own server URL with the key file, and the key never reaches the output', async () => {
  const seen: Seen[] = []
  server = fakeGbrain(seen)
  const base = `http://127.0.0.1:${server.port}`
  const config = join(home, 'hooks-config.json')
  writeFileSync(config, JSON.stringify({ enabled: { 'session-sanity': false, 'active-briefs': false },
    gbrain: { urls: { swarm: `${base}/swarm/mcp`, tasks: `${base}/task/mcp`, recall: `${base}/recall/mcp` } } }))
  mkdirSync(join(home, '.secrets'))
  writeFileSync(join(home, '.secrets', 'gbrain.env'), 'GBRAIN_BEARER=key-from-file\n')
  const start = JSON.stringify({ hook_event_name: 'SessionStart', session_id: 's', turn_id: 't', cwd: home, source: 'startup' })
  const opened = await runHook('SessionStart', start, { TYRANDE_HOOKS_CONFIG: config }, home, noProcess)
  expect(opened).toContain('/swarm/mcp: оплата')
  expect(opened).toContain('/task/mcp: оплата')
  const out = await runHook('UserPromptSubmit', promptInput(), { TYRANDE_HOOKS_CONFIG: config }, home, noProcess)
  expect(out).toContain('/recall/mcp: оплата через ЮKassa')
  expect(out).not.toContain('key-from-file')
  const called = seen.filter(request => request.tool).map(request => `${request.path} ${request.tool}`)
  expect(called).toEqual(['/swarm/mcp list_my_pending', '/task/mcp task_list', '/task/mcp agent_heartbeat', '/recall/mcp recall'])
  expect(seen.every(request => request.auth === 'Bearer key-from-file')).toBe(true)
})

test('[R17] a server missing from the switchboard is found through config.toml', async () => {
  const seen: Seen[] = []
  server = fakeGbrain(seen)
  const config = join(home, 'hooks-config.json')
  writeFileSync(config, JSON.stringify({ gbrain: { tools: { recall: { server: 'brain', name: 'recall' } } } }))
  mkdirSync(join(home, '.codex'))
  writeFileSync(join(home, '.codex', 'config.toml'), `[mcp_servers.brain]\nurl = "http://127.0.0.1:${server.port}/brain/mcp"\n`)
  const out = await runHook('UserPromptSubmit', promptInput(), { TYRANDE_HOOKS_CONFIG: config, GBRAIN_BEARER: 'env-key' }, home, noProcess)
  expect(out).toContain('/brain/mcp: оплата через ЮKassa')
  expect(out).not.toContain('env-key')
  expect(seen.every(request => request.auth === 'Bearer env-key')).toBe(true)
})
