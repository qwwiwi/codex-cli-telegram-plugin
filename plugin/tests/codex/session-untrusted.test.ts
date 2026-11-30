import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'

import { startExternalTasks } from '../../src/codex/external.js'
import type { CodexEvent, CodexServerRequest, Json } from '../../src/codex/rpc.js'
import { CodexSession, type ApprovalRequest } from '../../src/codex/session.js'
import { subagentWakeMessage } from '../../src/codex/subagent-wake.js'
import { bridgeThreadRole } from '../../src/codex/thread-role.js'

const dirs: string[] = []
const sessions: CodexSession[] = []

afterEach(() => {
  for (const session of sessions.splice(0)) session.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type Call = { method: string; params: Json }

// An in-memory app-server: records every request; `hold` keeps one method pending until released.
class HeldRpc {
  readonly calls: Call[] = []
  private readonly held = new Map<string, Array<(value: Json) => void>>()
  private turns = 0
  // Methods answered with an error (a Codex or relay that refuses them).
  readonly fail = new Set<string>()
  constructor(private readonly hold = new Set<string>()) {}

  async initialize(): Promise<void> {}

  request(method: string, params: Json): Promise<Json> {
    this.calls.push({ method, params })
    if (this.fail.has(method)) return Promise.reject(new Error('refused: ' + method))
    if (this.hold.has(method)) {
      return new Promise(resolve => {
        const queue = this.held.get(method) ?? []
        queue.push(resolve)
        this.held.set(method, queue)
      })
    }
    return Promise.resolve(this.answer(method, params))
  }

  release(method: string): void {
    for (const resolve of this.held.get(method)?.splice(0) ?? []) resolve(this.answer(method, {}))
  }

  methods(): string[] {
    return this.calls.map(call => call.method)
  }

  close(): void {}

  private answer(method: string, params: Json): Json {
    // The turn gate (turn-roles.md): every start reads the thread first; open replies report the mode Codex holds.
    const mode = {
      approvalPolicy: params.approvalPolicy,
      sandbox: params.sandbox === 'danger-full-access' ? { type: 'dangerFullAccess' } : {
        type: 'workspaceWrite', writableRoots: [params.cwd], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false,
      },
    }
    if (method === 'account/read') return { account: { type: 'chatgpt' } }
    if (method === 'thread/read') return { thread: { id: params.threadId, status: { type: 'idle' } } }
    if (method === 'thread/resume') return { thread: { id: 'forward-thread' }, model: 'gpt-test', ...mode }
    if (method === 'thread/start') return { thread: { id: 'thread-' + this.calls.length }, model: 'gpt-test', ...mode }
    if (method === 'turn/start') return { turn: { id: 'turn-' + ++this.turns } }
    return {}
  }
}

interface SessionInternals {
  rpc: { close(): void }
  receive(event: CodexEvent): void
  requestApproval(request: CodexServerRequest): Promise<Json | undefined>
}

function fixture(rpc: HeldRpc, options: {
  approve?: (request: ApprovalRequest) => Promise<'accept' | 'decline' | 'cancel'>
  chatAction?: (key: string, args: unknown, current: () => boolean, tool: string) =>
    Promise<{ contentItems: [{ type: 'inputText'; text: string }]; success: boolean }>
  // 'unset': KROT_CODEX_SANDBOX is not set, so the session gets no sandbox (server.ts startupSandbox).
  sandbox?: 'workspace-write' | 'danger-full-access' | 'unset'
} = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'krot-codex-untrusted-'))
  dirs.push(cwd)
  const sandbox = options.sandbox ?? 'danger-full-access'
  const session = new CodexSession({
    cwd, stateFile: join(cwd, 'thread.json'), env: process.env, ...(sandbox === 'unset' ? {} : { sandbox }),
    command: [process.execPath, join(import.meta.dir, 'fake-app-server.ts'), 'chatgpt'],
    ...(options.approve ? { approve: options.approve } : {}),
    ...(options.chatAction ? { chatAction: options.chatAction } : {}),
  }, () => {})
  sessions.push(session)
  const internals = session as unknown as SessionInternals
  internals.rpc.close()
  internals.rpc = rpc
  const complete = (threadId: string, turnId: string, text = 'done') => {
    internals.receive({ method: 'item/completed', params: { threadId, turnId,
      item: { type: 'agentMessage', phase: 'final_answer', text } } })
    internals.receive({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
  }
  return { session, internals, complete, cwd }
}

// The full Codex app-server workspaceWrite SandboxPolicy (v2 TurnStartParams):
// every field is required, a bare { type } is rejected by the real server.
function expectFullWorkspaceWrite(policy: unknown, cwd: string): void {
  expect(policy).toEqual({
    type: 'workspaceWrite', writableRoots: [cwd], networkAccess: true,
    excludeTmpdirEnvVar: false, excludeSlashTmp: false,
  })
  const roots = (policy as { writableRoots: unknown[] }).writableRoots
  for (const root of roots) expect(typeof root === 'string' && isAbsolute(root)).toBe(true)
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 5))
  expect(check()).toBe(true)
}

function turnStarts(rpc: HeldRpc): Json[] {
  return rpc.calls.filter(call => call.method === 'turn/start').map(call => call.params)
}

test('F1: an agent turn runs read-only without network or approvals and the next owner turn restores the mode', async () => {
  const rpc = new HeldRpc()
  const { session, complete } = fixture(rpc)
  const agent = session.run('agent input', [], undefined, { untrusted: true })
  await until(() => turnStarts(rpc).length === 1)
  const thread = String(turnStarts(rpc)[0]!.threadId)
  expect(turnStarts(rpc)[0]).toMatchObject({ approvalPolicy: 'never' })
  // Residual exposure (R3): an untrusted turn reads the workspace only, with no network and no writes.
  expect(turnStarts(rpc)[0]!.sandboxPolicy).toEqual({ type: 'readOnly', networkAccess: false })
  complete(thread, 'turn-1')
  await agent
  const owner = session.run('owner input')
  await until(() => turnStarts(rpc).length === 2)
  expect(turnStarts(rpc)[1]).toMatchObject({ sandboxPolicy: { type: 'dangerFullAccess' } })
  complete(thread, 'turn-2')
  await owner
  const plain = session.run('owner again')
  await until(() => turnStarts(rpc).length === 3)
  // R4-1: every owner turn carries the owner mode; Codex keeps the last override for later turns.
  expect(turnStarts(rpc)[2]).toMatchObject({ approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } })
  complete(thread, 'turn-3')
  await plain
})

test('S4: an untrusted main-thread turn never reaches owner approvals, questions or chat actions', async () => {
  const rpc = new HeldRpc()
  const approvals: ApprovalRequest[] = []
  let chatActions = 0
  const { session, internals, complete, cwd } = fixture(rpc, {
    approve: async request => { approvals.push(request); return 'accept' },
    chatAction: async () => { chatActions++; return { contentItems: [{ type: 'inputText', text: 'ok' }], success: true } },
  })
  const agent = session.run('agent input', [], undefined, { untrusted: true })
  await until(() => turnStarts(rpc).length === 1)
  const start = turnStarts(rpc)[0]!
  expect(start).toMatchObject({ approvalPolicy: 'never' })
  expect(start.sandboxPolicy).toEqual({ type: 'readOnly', networkAccess: false })
  const threadId = String(start.threadId)
  expect(threadId).toBe(String(session.currentThread))
  await until(() => session.isUntrustedTurn(threadId, 'turn-1'))
  const command = await internals.requestApproval({ id: 1, method: 'item/commandExecution/requestApproval',
    params: { threadId, turnId: 'turn-1', itemId: 'i1', command: 'ls', cwd: '/tmp' } })
  expect(command).toEqual({ decision: 'decline' })
  const tool = await internals.requestApproval({ id: 2, method: 'item/tool/call', params: {
    threadId, turnId: 'turn-1', callId: 'c1', namespace: null, tool: 'telegram_action', arguments: {} } })
  expect(tool).toBeUndefined()
  expect(await session.requestPolicyApproval({ kind: 'command', target: 'id', cwd,
    operation: { threadId, turnId: 'turn-1', itemId: 'i1' } })).toBe('decline')
  expect(approvals).toEqual([])
  expect(chatActions).toBe(0)
  complete(threadId, 'turn-1')
  expect((await agent).status).toBe('completed')
})

test('F1 (forward): a forward thread an older release persisted stays guest; its requests never reach the owner', async () => {
  const rpc = new HeldRpc()
  const asked: ApprovalRequest[] = []
  const cwd = mkdtempSync(join(tmpdir(), 'krot-codex-guest-'))
  dirs.push(cwd)
  const session = new CodexSession({
    cwd, stateFile: join(cwd, 'thread.json'), env: process.env, sandbox: 'workspace-write',
    command: [process.execPath, join(import.meta.dir, 'fake-app-server.ts'), 'chatgpt'],
    approve: async request => { asked.push(request); return 'accept' },
    guestThread: id => id === 'forward-thread',
  }, () => {})
  sessions.push(session)
  const internals = session as unknown as SessionInternals
  internals.rpc.close()
  internals.rpc = rpc
  expect(session.threadRole('forward-thread')).toBe('guest')
  expect(await session.resolveThreadRole('forward-thread')).toBe('guest')
  expect(await session.requestPolicyApproval({ kind: 'command', target: 'id', cwd,
    operation: { threadId: 'forward-thread', turnId: 'turn-0', itemId: 'i1' } })).toBe('decline')
  // N4: a guest hook request with only a session ID never reaches owner approval either.
  expect(await session.requestPolicyApproval({ kind: 'command', target: 'id', cwd, sessionId: 'forward-thread' }))
    .toBe('decline')
  expect(asked).toEqual([])
})

test('F1: in workspace-write mode the owner turn after an agent turn restores a full workspaceWrite policy', async () => {
  const rpc = new HeldRpc()
  const { session, complete, cwd } = fixture(rpc, { sandbox: 'workspace-write' })
  const agent = session.run('agent input', [], undefined, { untrusted: true })
  await until(() => turnStarts(rpc).length === 1)
  const thread = String(turnStarts(rpc)[0]!.threadId)
  complete(thread, 'turn-1')
  await agent
  const owner = session.run('owner input')
  await until(() => turnStarts(rpc).length === 2)
  expect(turnStarts(rpc)[1]).toMatchObject({ approvalPolicy: 'never' })
  expectFullWorkspaceWrite(turnStarts(rpc)[1]!.sandboxPolicy, cwd)
  complete(thread, 'turn-2')
  await owner
})

test('[R12][R13] a trusted Codex thread is offered the component tools and their calls reach the bridge by tool name', async () => {
  const rpc = new HeldRpc()
  const routed: unknown[] = []
  const { session, internals, complete } = fixture(rpc, {
    chatAction: async (_key, args, _current, tool) => {
      routed.push([tool, args])
      return { contentItems: [{ type: 'inputText', text: 'ok' }], success: true }
    },
  })
  const run = session.run('покажи итоги')
  await until(() => turnStarts(rpc).length === 1)
  const start = rpc.calls.find(call => call.method === 'thread/start')!.params as { dynamicTools: Array<{ name: string }> }
  expect(start.dynamicTools.map(tool => tool.name))
    .toEqual(['telegram_action', 'send_component', 'update_component', 'component_schema', 'render_preview'])
  const threadId = String(turnStarts(rpc)[0]!.threadId)
  await until(() => session.steerableTurn === 'turn-1')
  const call = (tool: string, id: number) => internals.requestApproval({ id, method: 'item/tool/call', params: {
    threadId, turnId: 'turn-1', callId: 'c' + id, namespace: null, tool, arguments: { component: 'kpi' } } })
  expect(await call('component_schema', 1)).toEqual({ contentItems: [{ type: 'inputText', text: 'ok' }], success: true })
  expect(await call('unknown_tool', 2)).toBeUndefined()
  expect(routed).toEqual([['component_schema', { component: 'kpi' }]])
  complete(threadId, 'turn-1')
  expect((await run).status).toBe('completed')
})

test('item 2: on connect the session pins every persisted guest thread on the root relay, in bounded chunks', async () => {
  const rpc = new HeldRpc()
  const cwd = mkdtempSync(join(tmpdir(), 'krot-codex-pins-'))
  dirs.push(cwd)
  const guests = Array.from({ length: 2500 }, (_, i) => 'guest-' + i)
  const session = new CodexSession({
    cwd, stateFile: join(cwd, 'thread.json'), env: process.env, sandbox: 'workspace-write',
    command: [process.execPath, join(import.meta.dir, 'fake-app-server.ts'), 'chatgpt'],
    relayGuestPins: () => guests,
  }, () => {})
  sessions.push(session)
  const internals = session as unknown as SessionInternals
  internals.rpc.close()
  internals.rpc = rpc
  await session.initialize()
  const pins = rpc.calls.filter(call => call.method === 'krot/guests/pin')
  expect(pins.map(call => (call.params as { threads: string[] }).threads.length)).toEqual([1000, 1000, 500])
  expect(pins.flatMap(call => (call.params as { threads: string[] }).threads)).toEqual(guests)
  // Before any thread opens.
  expect(rpc.methods().filter(method => method.startsWith('thread/'))).toEqual([])
})

test('item 2: without the root relay the session sends no pin request', async () => {
  const rpc = new HeldRpc()
  const { session } = fixture(rpc)
  await session.initialize()
  expect(rpc.methods()).not.toContain('krot/guests/pin')
})

test('item 4: a hook request with neither a session ID nor a turn ID is declined before any owner card', async () => {
  const asked: ApprovalRequest[] = []
  const rpc = new HeldRpc()
  const { session, cwd } = fixture(rpc, {
    approve: async request => { asked.push(request); return 'accept' },
  })
  expect(await session.requestPolicyApproval({ kind: 'command', target: 'id', cwd })).toBe('decline')
  expect(await session.requestPolicyApproval({ kind: 'file', target: '*** Begin Patch', cwd })).toBe('decline')
  expect(asked).toEqual([])
})

test('R3-A2: a session-only or cwd-less policy request during an untrusted turn never reaches the owner approval', async () => {
  const rpc = new HeldRpc()
  const approvals: ApprovalRequest[] = []
  const { session, complete, cwd } = fixture(rpc, {
    approve: async request => { approvals.push(request); return 'accept' },
  })
  const agent = session.run('agent input', [], undefined, { untrusted: true })
  await until(() => turnStarts(rpc).length === 1)
  const threadId = String(turnStarts(rpc)[0]!.threadId)
  await until(() => session.isUntrustedTurn(threadId, 'turn-1'))
  expect(await session.requestPolicyApproval({ kind: 'command', target: 'id', cwd, sessionId: threadId })).toBe('decline')
  expect(await session.requestPolicyApproval({ kind: 'command', target: 'id',
    operation: { threadId, turnId: 'turn-1', itemId: 'i1' } })).toBe('decline')
  expect(approvals).toEqual([])
  complete(threadId, 'turn-1')
  await agent
  // No running turn: nothing proves a trusted turn asked, so no owner card either.
  expect(await session.requestPolicyApproval({ kind: 'command', target: 'id', cwd, sessionId: threadId })).toBe('decline')
  expect(approvals).toEqual([])
  // A trusted owner turn on the same thread keeps its session-only fallback.
  const owner = session.run('owner input')
  await until(() => turnStarts(rpc).length === 2)
  await until(() => session.steerableTurn === 'turn-2')
  expect(await session.requestPolicyApproval({ kind: 'command', target: 'id', cwd, sessionId: threadId })).toBe('accept')
  expect(approvals).toHaveLength(1)
  complete(threadId, 'turn-2')
  await owner
})

function settingsUpdates(rpc: HeldRpc): Json[] {
  return rpc.calls.filter(call => call.method === 'thread/settings/update').map(call => call.params)
}

test('R4-1: an owner turn after a bridge restart sends the owner mode, so a restriction Codex kept never sticks', async () => {
  const rpc = new HeldRpc()
  const { session, complete, cwd } = fixture(rpc, { sandbox: 'workspace-write' })
  // A fresh session knows nothing of the turns before the restart: the first owner turn still carries the mode.
  const owner = session.run('owner input')
  await until(() => turnStarts(rpc).length === 1)
  expect(turnStarts(rpc)[0]).toMatchObject({ approvalPolicy: 'never' })
  expectFullWorkspaceWrite(turnStarts(rpc)[0]!.sandboxPolicy, cwd)
  complete(String(turnStarts(rpc)[0]!.threadId), 'turn-1')
  await owner
})

test('R4-1: forward then /goal: the owner mode is restored before thread/goal/set, so the goal turns run in it', async () => {
  const rpc = new HeldRpc()
  const { session, complete, cwd } = fixture(rpc, { sandbox: 'workspace-write' })
  const agent = session.run('forwarded post', [], undefined, { untrusted: true })
  await until(() => turnStarts(rpc).length === 1)
  const thread = String(turnStarts(rpc)[0]!.threadId)
  // While the untrusted turn runs nothing restores the mode: Codex applies settings per step, also to a running turn.
  expect(settingsUpdates(rpc)).toEqual([])
  complete(thread, 'turn-1')
  await agent
  rpc.calls.splice(0)
  await session.setGoal(thread, 'active', 'Ship the release')
  const methods = rpc.methods()
  const goalAt = methods.indexOf('thread/goal/set')
  expect(goalAt).toBeGreaterThan(-1)
  // Goal turns start inside Codex from the thread settings: the restore must come before the goal.
  expect(methods.slice(0, goalAt)).toContain('thread/settings/update')
  const update = settingsUpdates(rpc).at(-1)!
  expect(update).toMatchObject({ threadId: thread, approvalPolicy: 'never' })
  expectFullWorkspaceWrite(update.sandboxPolicy, cwd)
})

test('R4-1: an untrusted turn restores the owner mode once it has ended, for a goal Codex continues by itself', async () => {
  const rpc = new HeldRpc()
  const { session, complete } = fixture(rpc)
  const agent = session.run('agent input', [], undefined, { untrusted: true })
  await until(() => turnStarts(rpc).length === 1)
  const thread = String(turnStarts(rpc)[0]!.threadId)
  expect(settingsUpdates(rpc)).toEqual([])
  complete(thread, 'turn-1')
  await agent
  expect(settingsUpdates(rpc)).toEqual([
    { threadId: thread, approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } },
  ])
})

test('R4-1: when the owner mode cannot be restored, /goal is refused instead of running restricted', async () => {
  const rpc = new HeldRpc()
  const { session, complete } = fixture(rpc)
  const agent = session.run('forwarded post', [], undefined, { untrusted: true })
  await until(() => turnStarts(rpc).length === 1)
  const thread = String(turnStarts(rpc)[0]!.threadId)
  rpc.fail.add('thread/settings/update')
  complete(thread, 'turn-1')
  await agent
  await expect(session.setGoal(thread, 'active', 'Ship the release')).rejects.toThrow()
  expect(rpc.methods()).not.toContain('thread/goal/set')
  // Pausing needs no mode.
  await session.setGoal(thread, 'paused')
  expect(rpc.methods()).toContain('thread/goal/set')
})

test('R4-1 review: /goal while an untrusted turn runs is refused before any restore reaches that turn', async () => {
  const rpc = new HeldRpc()
  const { session, complete } = fixture(rpc)
  const agent = session.run('forwarded post', [], undefined, { untrusted: true })
  await until(() => turnStarts(rpc).length === 1)
  const thread = String(turnStarts(rpc)[0]!.threadId)
  await expect(session.setGoal(thread, 'active', 'Ship the release')).rejects.toThrow()
  expect(settingsUpdates(rpc)).toEqual([])
  expect(rpc.methods()).not.toContain('thread/goal/set')
  complete(thread, 'turn-1')
  await agent
})

// R4-2: the production permission hook asks the production role endpoint about this session's turns.
const hookScript = join(import.meta.dir, '..', '..', 'scripts', 'codex-permission-hook.ts')
const policyToken = 'q'.repeat(40)

async function hookBridge(session: CodexSession, cwd: string) {
  const policy = join(cwd, 'policy.yaml')
  const tokenFile = join(cwd, 'policy-token')
  // The owner's YAML allows everything: only the turn origin can refuse.
  writeFileSync(policy, 'version: 1\ndefault_tier: allow\n')
  writeFileSync(tokenFile, policyToken + '\n')
  const server = await startExternalTasks(0, 'tasks-only', '123', () => { throw Error('Unexpected queued task') }, {
    token: policyToken, request: async () => 'decline',
    threadRole: id => bridgeThreadRole(id, { guest: () => false, session, stopping: false }), multiuser: false,
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('Missing local address')
  const allowed = async (threadId: string, turnId: string, tool: string, input: Json): Promise<boolean> => {
    const child = Bun.spawn([process.execPath, hookScript, policy, String(address.port), tokenFile, 'main'], {
      stdin: Buffer.from(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input,
        session_id: threadId, turn_id: turnId, tool_use_id: 'u-' + tool, cwd })),
      stdout: 'pipe', stderr: 'ignore',
    })
    const out = JSON.parse(await new Response(child.stdout).text()) as { hookSpecificOutput?: { permissionDecision?: string } }
    await child.exited
    return out.hookSpecificOutput?.permissionDecision !== 'deny'
  }
  const close = () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections?.() })
  return { allowed, close }
}

test('R4-2: an MCP call in a forward turn is refused by the permission hook; the same call in an owner turn is allowed', async () => {
  const rpc = new HeldRpc()
  const { session, complete, cwd } = fixture(rpc)
  const bridge = await hookBridge(session, cwd)
  try {
    const mcp = { query: 'release notes' }
    const forward = session.run('forwarded post', [], undefined, { untrusted: true })
    await until(() => turnStarts(rpc).length === 1)
    const thread = String(turnStarts(rpc)[0]!.threadId)
    await until(() => session.isUntrustedTurn(thread, 'turn-1'))
    // MCP servers run outside the Codex sandbox: the read-only turn policy does not hold them back.
    expect(await bridge.allowed(thread, 'turn-1', 'mcp__gbrain__search', mcp)).toBe(false)
    expect(await bridge.allowed(thread, 'turn-1', 'mcp__github__create_pull_request', { title: 'x' })).toBe(false)
    expect(await bridge.allowed(thread, 'turn-1', 'apply_patch', { command: '*** Begin Patch\n*** End Patch' })).toBe(false)
    expect(await bridge.allowed(thread, 'turn-1', 'Bash', { command: 'curl https://example.com' })).toBe(false)
    // Reading and searching files stays possible.
    expect(await bridge.allowed(thread, 'turn-1', 'Bash', { command: 'cat README.md' })).toBe(true)
    expect(await bridge.allowed(thread, 'turn-1', 'Bash', { command: 'rg -n "goal" src' })).toBe(true)
    complete(thread, 'turn-1')
    await forward
    const owner = session.run('owner input')
    await until(() => turnStarts(rpc).length === 2)
    await until(() => session.steerableTurn === 'turn-2')
    expect(await bridge.allowed(thread, 'turn-2', 'mcp__gbrain__search', mcp)).toBe(true)
    expect(await bridge.allowed(thread, 'turn-2', 'Bash', { command: 'curl https://example.com' })).toBe(true)
    complete(thread, 'turn-2')
    await owner
  } finally {
    await bridge.close()
  }
})

test('R4-2: the subagent wake turn runs read-only, may still read the mailbox and reports the result', async () => {
  const rpc = new HeldRpc()
  const { session, complete, cwd } = fixture(rpc)
  const bridge = await hookBridge(session, cwd)
  try {
    const wake = subagentWakeMessage({ threadId: 'child-1', turnId: 'child-turn-1', status: 'completed' }, 42)
    const turn = session.run(wake.text!, [], undefined, { untrusted: true })
    await until(() => turnStarts(rpc).length === 1)
    const thread = String(turnStarts(rpc)[0]!.threadId)
    expect(turnStarts(rpc)[0]).toMatchObject({ approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly', networkAccess: false } })
    await until(() => session.isUntrustedTurn(thread, 'turn-1'))
    // The child's answer is already in the parent's mailbox (no tool needed); the collaboration read tools stay open.
    for (const tool of ['wait_agent', 'list_agents']) {
      expect(await bridge.allowed(thread, 'turn-1', tool, { targets: ['child-1'] })).toBe(true)
    }
    // Nothing else: no new work for subagents, no MCP, no writes.
    for (const tool of ['spawn_agent', 'send_message', 'followup_task', 'interrupt_agent', 'mcp__gbrain__put_page']) {
      expect(await bridge.allowed(thread, 'turn-1', tool, { message: 'x' })).toBe(false)
    }
    complete(thread, 'turn-1', 'Субагент закончил отчёт: 12 страниц.')
    expect(await turn).toMatchObject({ status: 'completed', text: 'Субагент закончил отчёт: 12 страниц.' })
  } finally {
    await bridge.close()
  }
})

// The owner mode is the configured one (KROT_CODEX_SANDBOX, approvals as configured), never a fixed
// workspaceWrite: the owner may run his agent with danger-full-access on purpose.
test('owner mode: with danger-full-access every owner turn and every restore send dangerFullAccess, forwards stay readOnly', async () => {
  const rpc = new HeldRpc()
  const { session, complete } = fixture(rpc, { sandbox: 'danger-full-access' })
  const owner = session.run('owner input')
  await until(() => turnStarts(rpc).length === 1)
  const thread = String(turnStarts(rpc)[0]!.threadId)
  expect(turnStarts(rpc)[0]).toMatchObject({ approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } })
  complete(thread, 'turn-1')
  await owner
  const forward = session.run('forwarded post', [], undefined, { untrusted: true })
  await until(() => turnStarts(rpc).length === 2)
  expect(turnStarts(rpc)[1]).toMatchObject({ approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly', networkAccess: false } })
  // Nothing restores the mode while the forward runs.
  expect(settingsUpdates(rpc)).toEqual([])
  complete(thread, 'turn-2')
  await forward
  expect(settingsUpdates(rpc)).toEqual([
    { threadId: thread, approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } },
  ])
  rpc.calls.splice(0)
  await session.setGoal(thread, 'active', 'Ship the release')
  const methods = rpc.methods()
  const goalAt = methods.indexOf('thread/goal/set')
  expect(goalAt).toBeGreaterThan(-1)
  expect(methods.slice(0, goalAt)).toEqual(['thread/settings/update'])
  expect(settingsUpdates(rpc)).toEqual([
    { threadId: thread, approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } },
  ])
})

test('owner mode: KROT_CODEX_SANDBOX unset keeps the v063 mode: workspace-write thread, workspaceWrite policy, configured approvals', async () => {
  const rpc = new HeldRpc()
  const approve = async () => 'accept' as const
  const { session, complete, cwd } = fixture(rpc, { sandbox: 'unset', approve })
  const owner = session.run('owner input')
  await until(() => turnStarts(rpc).length === 1)
  // v063 opened the main thread in workspace-write when the variable was unset (session.ts permissions()).
  expect(rpc.calls.find(call => call.method === 'thread/start')!.params).toMatchObject({
    approvalPolicy: 'on-request', sandbox: 'workspace-write',
  })
  const thread = String(turnStarts(rpc)[0]!.threadId)
  expect(turnStarts(rpc)[0]).toMatchObject({ approvalPolicy: 'on-request' })
  expectFullWorkspaceWrite(turnStarts(rpc)[0]!.sandboxPolicy, cwd)
  complete(thread, 'turn-1')
  await owner
  const forward = session.run('forwarded post', [], undefined, { untrusted: true })
  await until(() => turnStarts(rpc).length === 2)
  expect(turnStarts(rpc)[1]).toMatchObject({ approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly', networkAccess: false } })
  complete(thread, 'turn-2')
  await forward
  rpc.calls.splice(0)
  await session.setGoal(thread, 'active', 'Ship the release')
  const updates = settingsUpdates(rpc)
  expect(updates).toHaveLength(1)
  expect(updates[0]).toMatchObject({ threadId: thread, approvalPolicy: 'on-request' })
  expectFullWorkspaceWrite(updates[0]!.sandboxPolicy, cwd)
})
