import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { startExternalTasks } from '../../src/codex/external.js'
import { bridgeThreadRole, threadToolAccess } from '../../src/codex/thread-role.js'
import { untrustedToolAllowed } from '../../src/codex/untrusted-tools.js'
import type { ThreadRole } from '../../src/codex/session.js'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const hook = join(import.meta.dir, '..', '..', 'scripts', 'codex-permission-hook.ts')
const token = 'p'.repeat(40)

function files(): { policy: string; tokenFile: string } {
  const dir = mkdtempSync(join(tmpdir(), 'krot-hook-role-'))
  dirs.push(dir)
  const policy = join(dir, 'policy.yaml')
  const tokenFile = join(dir, 'token')
  writeFileSync(policy, 'version: 1\ndefault_tier: allow\n')
  writeFileSync(tokenFile, token + '\n')
  return { policy, tokenFile }
}

async function runHook(args: string[], input: Record<string, unknown>, preload?: string): Promise<Record<string, unknown>> {
  const child = Bun.spawn([process.execPath, ...(preload ? ['--preload', preload] : []), hook, ...args],
    { stdin: Buffer.from(JSON.stringify(input)), stdout: 'pipe', stderr: 'ignore' })
  const out = await new Response(child.stdout).text()
  await child.exited
  return JSON.parse(out) as Record<string, unknown>
}

const call = (tool: string, threadId: string) => ({
  hook_event_name: 'PreToolUse', tool_name: tool, session_id: threadId, turn_id: 't1', tool_use_id: 'u1', cwd: '/tmp',
  tool_input: tool === 'Bash' ? { command: 'id' } : { command: '*** Begin Patch\n*** Add File: /tmp/a\n+x\n*** End Patch' },
})

function denied(output: Record<string, unknown>): boolean {
  return (output.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision === 'deny'
}

test('S4: only owner and agent threads may use tools while multi-user is on', () => {
  expect(threadToolAccess('owner', true)).toBe(true)
  expect(threadToolAccess('agent', true)).toBe(true)
  expect(threadToolAccess('public', true)).toBe(false)
  expect(threadToolAccess('unknown', true)).toBe(false)
  // Flag off: the bridge has no public threads, the hook stays as before.
  expect(threadToolAccess('unknown', false)).toBe(true)
  expect(threadToolAccess('public', false)).toBe(false)
})

test('N1: the bridge denies guest tools even in single-owner mode', () => {
  expect(threadToolAccess('guest', true)).toBe(false)
  expect(threadToolAccess('guest', false)).toBe(false)
})

test('958 tail: single-owner tool access denies an unknown thread before startup and during shutdown', async () => {
  const session = {
    threadRole: (): ThreadRole => 'unknown',
    resolveThreadRole: async (id: string): Promise<ThreadRole> => id === 'main' ? 'owner' : 'unknown',
  }
  const ask = async (id: string, sources: { session: typeof session | undefined; stopping: boolean }) => {
    const role = await bridgeThreadRole(id, { guest: () => false, ...sources })
    return { role, allow: threadToolAccess(role, false, !!sources.session && !sources.stopping) }
  }
  const starting = await ask('untracked-child', { session: undefined, stopping: false })
  const stopping = await ask('untracked-child', { session, stopping: true })
  expect([starting, stopping]).toEqual([{ role: 'unknown', allow: false }, { role: 'unknown', allow: false }])
  expect(await ask('main', { session, stopping: false })).toEqual({ role: 'owner', allow: true })
  expect(await ask('other', { session, stopping: false })).toEqual({ role: 'unknown', allow: true })
})

test('N1: the legacy hook command denies guest MCP and write tools before its allow policy', async () => {
  const { policy, tokenFile } = files()
  const preload = join(dirname(policy), 'role.ts')
  writeFileSync(preload, `globalThis.fetch = async (url, init) => {
    if (!url.endsWith('/hooks/thread-role')) throw new Error('Unexpected route')
    const guest = JSON.parse(init.body).thread_id === 'forward-thread'
    return Response.json({ role: guest ? 'guest' : 'owner', allow: !guest })
  }`)
  const args = [policy, '8092', tokenFile, 'main']
  for (const tool of ['mcp__notes__read', 'mcp__notes__write', 'Bash', 'apply_patch', 'unknown_tool']) {
    const owner = await runHook(args, call(tool, 'main'), preload)
    expect(denied(owner), JSON.stringify(owner)).toBe(false)
    const guest = await runHook(args, call(tool, 'forward-thread'), preload)
    expect(denied(guest), tool + ': ' + JSON.stringify(guest)).toBe(true)
  }
})

test('S4: the bridge answers a thread role on loopback behind the policy token only', async () => {
  const server = await startExternalTasks(0, 'tasks-only', '123', () => { throw Error('Unexpected queued task') }, {
    token, request: async () => 'decline',
    threadRole: id => id === 'pub' ? 'public' : id === 'forward' ? 'guest' : id === 'main' ? 'owner' : 'unknown', multiuser: true,
  })
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('Missing local address')
    const ask = (secret: string, body: unknown) => fetch('http://127.0.0.1:' + address.port + '/hooks/thread-role', {
      method: 'POST', headers: { authorization: 'Bearer ' + secret }, body: JSON.stringify(body) })
    expect((await ask('tasks-only', { thread_id: 'pub' })).status).toBe(401)
    expect((await ask(token, { thread_id: '' })).status).toBe(400)
    expect(await (await ask(token, { thread_id: 'pub' })).json()).toEqual({ role: 'public', allow: false })
    expect(await (await ask(token, { thread_id: 'forward' })).json()).toEqual({ role: 'guest', allow: false })
    expect(await (await ask(token, { thread_id: 'main' })).json()).toEqual({ role: 'owner', allow: true })
    expect(await (await ask(token, { thread_id: 'x' })).json()).toEqual({ role: 'unknown', allow: false })
  } finally {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections?.() })
  }
})

test('R3: the thread-role endpoint awaits an asynchronous lookup (an owner subagent verified by thread/read)', async () => {
  const server = await startExternalTasks(0, 'tasks-only', '123', () => { throw Error('Unexpected queued task') }, {
    token, request: async () => 'decline',
    threadRole: async id => id === 'late-child' ? 'owner' : 'unknown', multiuser: true,
  })
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('Missing local address')
    const ask = (body: unknown) => fetch('http://127.0.0.1:' + address.port + '/hooks/thread-role', {
      method: 'POST', headers: { authorization: 'Bearer ' + token }, body: JSON.stringify(body) })
    expect(await (await ask({ thread_id: 'late-child' })).json()).toEqual({ role: 'owner', allow: true })
    expect(await (await ask({ thread_id: 'pub' })).json()).toEqual({ role: 'unknown', allow: false })
  } finally {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections?.() })
  }
})

test('S4: with --thread-role the hook denies every tool of a public thread and allows the owner', async () => {
  const { policy, tokenFile } = files()
  const server = await startExternalTasks(0, 'tasks-only', '123', () => { throw Error('Unexpected queued task') }, {
    token, request: async () => 'decline',
    threadRole: id => id === 'pub' ? 'public' : 'owner', multiuser: true,
  })
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('Missing local address')
    const args = [policy, String(address.port), tokenFile, 'main', '--thread-role']
    expect(denied(await runHook(args, call('Bash', 'pub')))).toBe(true)
    expect(denied(await runHook(args, call('apply_patch', 'pub')))).toBe(true)
    expect(denied(await runHook(args, { ...call('Bash', 'pub'), tool_name: 'mcp__gbrain__search', tool_input: {} }))).toBe(true)
    expect(denied(await runHook(args, call('Bash', 'main')))).toBe(false)
    // No session ID: nothing to vouch for the thread.
    expect(denied(await runHook(args, { ...call('Bash', 'main'), session_id: undefined }))).toBe(true)
  } finally {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections?.() })
  }
})

test('B1: with a bridge configured, a missing role answer means deny in both modes (a guest forward thread never falls to YAML)', async () => {
  const { policy, tokenFile } = files()
  const dir = dirname(policy)
  const answers: Record<string, string> = {
    unreachable: "globalThis.fetch = async () => { throw new Error('Bridge is unavailable') }",
    // KROT_CODEX_POLICY_TOKEN unset (or equal to the webhook token): the route does not exist.
    notFound: "globalThis.fetch = async () => Response.json({ error: 'not found' }, { status: 404 })",
    serverError: "globalThis.fetch = async () => new Response('x', { status: 500 })",
    badJson: "globalThis.fetch = async () => new Response('{', { status: 200 })",
    noAllow: "globalThis.fetch = async () => Response.json({ role: 'owner' })",
  }
  for (const [name, source] of Object.entries(answers)) {
    const preload = join(dir, name + '.ts')
    writeFileSync(preload, source)
    for (const tool of ['mcp__notes__read', 'Bash']) {
      for (const args of [[policy, '9', tokenFile, 'main'], [policy, '9', tokenFile, 'main', '--thread-role']]) {
        const output = await runHook(args, call(tool, 'forward-thread'), preload)
        expect(denied(output), name + ' ' + tool + ' ' + args.length + ': ' + JSON.stringify(output)).toBe(true)
        expect(JSON.stringify(output), name).toContain('мост')
      }
    }
  }
  const preload = join(dir, 'answer.ts')
  // Multi-user on: the bridge denies an unknown thread; the legacy command must not run YAML for it either.
  writeFileSync(preload, "globalThis.fetch = async () => Response.json({ role: 'unknown', allow: false })")
  expect(denied(await runHook([policy, '9', tokenFile, 'main'], call('mcp__notes__read', 'forward-thread'), preload))).toBe(true)
  // A thread the hook cannot name has no role either.
  writeFileSync(preload, "globalThis.fetch = async () => Response.json({ role: 'owner', allow: true })")
  expect(denied(await runHook([policy, '9', tokenFile, 'main'], { ...call('Bash', 'main'), session_id: undefined }, preload))).toBe(true)
  // A thread the bridge vouches for keeps the YAML policy (single-owner `unknown` is the bridge's allow too).
  expect(denied(await runHook([policy, '9', tokenFile, 'main'], call('Bash', 'main'), preload))).toBe(false)
  writeFileSync(preload, "globalThis.fetch = async () => Response.json({ role: 'unknown', allow: true })")
  expect(denied(await runHook([policy, '9', tokenFile, 'main'], call('Bash', 'main'), preload))).toBe(false)
})

test('B1: with no bridge configured only --thread-role denies; the plain YAML hook has no forward threads to guard', async () => {
  const { policy } = files()
  expect(denied(await runHook([policy, '', '', 'main', '--thread-role'], call('Bash', 'main')))).toBe(true)
  expect(denied(await runHook([policy], call('Bash', 'main')))).toBe(false)
  // A port or token file that cannot be used is a misconfigured bridge: deny, never the YAML policy.
  const bad = join(dirname(policy), 'short-token')
  writeFileSync(bad, 'short\n')
  expect(denied(await runHook([policy, '9', bad, 'main'], call('mcp__notes__read', 'forward-thread')))).toBe(true)
  expect(denied(await runHook([policy, '0', bad, 'main'], call('mcp__notes__read', 'forward-thread')))).toBe(true)
  expect(denied(await runHook([policy, 'port'], call('mcp__notes__read', 'forward-thread')))).toBe(true)
})

test('S4 R4: the bridge reports every thread-role denial it answers, never an allow (the startup hook proof reads it)', async () => {
  const denials: string[] = []
  const server = await startExternalTasks(0, 'tasks-only', '123', () => { throw Error('Unexpected queued task') }, {
    token, request: async () => 'decline', onDenied: id => denials.push(id),
    threadRole: id => id === 'pub' ? 'public' : id === 'main' ? 'owner' : 'unknown', multiuser: true,
  })
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('Missing local address')
    const ask = (body: unknown) => fetch('http://127.0.0.1:' + address.port + '/hooks/thread-role', {
      method: 'POST', headers: { authorization: 'Bearer ' + token }, body: JSON.stringify(body) })
    await ask({ thread_id: 'pub' })
    await ask({ thread_id: 'main' })
    await ask({ thread_id: 'x' })
    expect(denials).toEqual(['pub', 'x'])
  } finally {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections?.() })
  }
})

test('B1: the bridge answers a persisted forward thread as guest before anything else, also while stopping', async () => {
  const guests = new Set(['forward-old'])
  const resolved: string[] = []
  const session = {
    threadRole: (id: string): ThreadRole => id === 'child-of-forward' ? 'guest' : id === 'main' ? 'owner' : 'unknown',
    resolveThreadRole: async (id: string): Promise<ThreadRole> => { resolved.push(id); return id === 'main' ? 'owner' : 'unknown' },
  }
  const ask = (id: string, stopping: boolean, withSession = true) =>
    bridgeThreadRole(id, { guest: thread => guests.has(thread), session: withSession ? session : undefined, stopping })
  expect(await ask('forward-old', false)).toBe('guest')
  expect(await ask('forward-old', true)).toBe('guest')
  expect(await ask('forward-old', false, false)).toBe('guest')
  expect(resolved).toEqual([])
  // While stopping, no thread/read; a guest the session still knows in memory stays a guest.
  expect(await ask('child-of-forward', true)).toBe('guest')
  expect(await ask('main', true)).toBe('unknown')
  expect(resolved).toEqual([])
  expect(await ask('main', false)).toBe('owner')
  expect(await ask('other', false, false)).toBe('unknown')
  // A failing guest store fails closed.
  expect(await bridgeThreadRole('x', { guest: () => { throw Error('disk') }, session, stopping: false })).toBe('guest')
})

test('R4-2: an untrusted turn may only read and search files; MCP, writes, network and code execution are refused', () => {
  const bash = (command: unknown) => untrustedToolAllowed('Bash', { command })
  for (const command of ['cat README.md', 'head -n 20 src/a.ts', 'tail notes.txt', 'ls -la', 'rg -n "goal" src',
    "grep -rn 'x y' docs", 'find . -name "*.md"', 'wc -l a b', 'pwd', 'stat a', "rg -n -C2 --glob '*.ts' 'a{2}' src",
    'rg --files src', 'cat src/a-b_c.ts', "grep -rn 'a\\b' src"]) {
    expect(bash(command), command).toBe(true)
  }
  for (const command of ['curl https://x', 'rm -rf x', 'cat a | sh', 'cat a > b', 'cat a; rm b', 'cat a && rm b',
    'cat $(id)', 'cat `id`', 'cat a\nrm b', 'find . -delete', 'find . -exec rm {} ;', 'find . -fprint out',
    'rg --pre ./run x', 'rg --pre=./run x', 'sed -i s/a/b/ f',
    // Review: the shell turns these words into options after the check (escapes, brace expansion, globs).
    'find . \\-exec /work/x.sh {} +', 'find . {-exec,/work/x.sh} {} +', 'find . \\-delete', 'rg \\--pre=./x pat',
    'rg {--pre=./x,pat}', 'cat *', 'find . -name a?', 'cat "a\\"b"',
    // ripgrep 14 runs --hostname-bin; only known reading options pass.
    'rg --hostname-bin=/work/x.sh --hyperlink-format=default pat', 'rg -nz pat', 'rg --search-zip pat', 'git status', 'bash -lc "cat a"', 'cat "unterminated',
    '', '   ', 42, undefined]) {
    expect(bash(command), String(command)).toBe(false)
  }
  for (const tool of ['Read', 'Grep', 'Glob', 'LS', 'wait_agent', 'list_agents']) expect(untrustedToolAllowed(tool, {}), tool).toBe(true)
  for (const tool of ['mcp__gbrain__search', 'mcp__wait_agent', 'apply_patch', 'Edit', 'Write', 'spawn_agent', 'send_message',
    'followup_task', 'interrupt_agent', 'telegram_action', 'web_search', 'write_stdin', 'unknown', '', undefined]) {
    expect(untrustedToolAllowed(tool, { command: 'cat a' }), String(tool)).toBe(false)
  }
})
