import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findSecretKinds } from '../../src/safety/redact.js'
import { DEFAULT_CONFIG, loadConfig, type HooksConfig } from '../../../codex-hooks/src/config.js'
import { dispatch } from '../../../codex-hooks/src/dispatch.js'
import type { Gbrain, HookContext, Json, Runner } from '../../../codex-hooks/src/types.js'

const SHA = 'c'.repeat(40)
const AGENT = 'agent-a'
// The switchboard as the tests run it: defaults plus an agent id (the pack ships none).
const BASE = loadConfig(join(tmpdir(), 'codex-hooks-no-such-config.json'), () => undefined, { CODEX_HOOKS_AGENT_ID: AGENT })
const GITHUB_TOKEN = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'

let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'codex-hooks-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

interface Fake { ctx: HookContext; logs: string[]; calls: Array<[string, string, Json]>; pings: string[]; argvs: string[] }

function fake(event: string, input: Json, options: {
  run?: Record<string, { code: number; stdout: string }>
  gbrain?: (tool: string, args: Json, server: string) => Promise<string>
  // Servers that do not answer the MCP handshake (the others do when `gbrain` is set).
  offline?: string[]
  // gbrain not configured: ctx.gbrain is undefined and this is the reason.
  gbrainOff?: string
  config?: Partial<HooksConfig>
  now?: number
  secrets?: string[]
  workspace?: string
} = {}): Fake {
  const logs: string[] = []
  const calls: Array<[string, string, Json]> = []
  const pings: string[] = []
  const argvs: string[] = []
  const run: Runner = (argv) => {
    const key = argv.join(' ')
    argvs.push(key)
    const hit = Object.entries(options.run ?? {}).find(([prefix]) => key.startsWith(prefix))
    return hit ? hit[1] : { code: 1, stdout: '' }
  }
  const gbrain: Gbrain = {
    call: async (server, tool, args) => {
      calls.push([server, tool, args])
      if (!options.gbrain) throw new Error('gbrain offline')
      return options.gbrain(tool, args, server)
    },
    ping: async server => {
      pings.push(server)
      if (!options.gbrain || options.offline?.includes(server)) throw new Error('gbrain offline')
    },
  }
  const stateDir = join(root, 'state')
  mkdirSync(stateDir, { recursive: true })
  const ctx: HookContext = {
    event: event as HookContext['event'],
    input: { hook_event_name: event, session_id: 's1', turn_id: 't1', cwd: join(root, 'repo'), ...input },
    config: { ...BASE, ...options.config },
    home: root,
    codexHome: join(root, '.codex'),
    stateDir,
    now: () => options.now ?? Date.parse('2026-11-26T12:00:00Z'),
    run,
    gbrain: options.gbrainOff === undefined ? gbrain : undefined,
    ...(options.gbrainOff === undefined ? {} : { gbrainOff: options.gbrainOff }),
    log: message => logs.push(message),
    secrets: options.secrets ?? [],
    // The test root lives under the system temp dir: count no temp dir as scratch here.
    tmpDirs: [],
    ...(options.workspace ? { workspace: options.workspace } : {}),
  }
  return { ctx, logs, calls, pings, argvs }
}

function repoRun(branch: string, extra: Record<string, { code: number; stdout: string }> = {}, repo = join(root, 'repo')) {
  return {
    ...extra,
    [`git -C ${repo} rev-parse --abbrev-ref HEAD`]: { code: 0, stdout: `${branch}\n` },
    [`git -C ${repo} rev-parse --show-toplevel`]: { code: 0, stdout: `${repo}\n` },
    [`git -C ${repo} rev-parse HEAD`]: { code: 0, stdout: `${SHA}\n` },
    [`git -C ${repo} rev-parse --verify --quiet`]: { code: 0, stdout: `${SHA}\n` },
    [`git -C ${repo} status --porcelain`]: { code: 0, stdout: '' },
  }
}

describe('secret shapes shared with the bridge redactor', () => {
  test('[R17] finds token-shaped secrets and ignores commit hashes', () => {
    expect(findSecretKinds(`token=${GITHUB_TOKEN}`)).toContain('github')
    expect(findSecretKinds('Authorization: Bearer abcdefghijklmnop')).toContain('bearer')
    expect(findSecretKinds(`commit ${SHA}\n10.1.2.3`)).toEqual([])
  })
})

describe('PreToolUse', () => {
  test('[R17] safety deny comes back as permissionDecision deny with a Russian reason', async () => {
    const { ctx } = fake('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'cat .env' } })
    const out = await dispatch(ctx)
    expect(out).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
      permissionDecisionReason: expect.stringMatching(/секрет/) } })
  })

  test('[R17] an allowed command yields an empty object', async () => {
    const { ctx } = fake('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'rm -rf ./build' } }, { run: repoRun('feature/x') })
    expect(await dispatch(ctx)).toEqual({})
  })

  test('[R17] the git gate reads a green check receipt recorded by PostToolUse', async () => {
    const run = repoRun('feature/x', { [`test -x ${join(root, 'repo')}/scripts/check.sh`]: { code: 0, stdout: '' } })
    const push = { tool_name: 'exec_command', tool_input: { cmd: 'git push origin feature/x' } }
    const before = await dispatch(fake('PreToolUse', push, { run }).ctx)
    expect(JSON.stringify(before)).toContain('check.sh')
    await checkRun('scripts/check.sh', 'Process exited with code 0\nall green', run)
    expect(await dispatch(fake('PreToolUse', push, { run }).ctx)).toEqual({})
  })

  // PreToolUse then PostToolUse of one shell call, as Codex sends them (same tool_use_id).
  async function checkRun(cmd: string, response: unknown, run: Record<string, { code: number; stdout: string }>,
    after = run, id = 'u1') {
    const input = { tool_name: 'exec_command', tool_use_id: id, tool_input: { cmd } }
    await dispatch(fake('PreToolUse', input, { run }).ctx)
    await dispatch(fake('PostToolUse', { ...input, tool_response: response }, { run: after }).ctx)
  }
  const pushDenied = async (run: Record<string, { code: number; stdout: string }>) => JSON.stringify(await dispatch(fake('PreToolUse',
    { tool_name: 'exec_command', tool_input: { cmd: 'git push origin feature/x' } }, { run }).ctx)).includes('deny')

  test('[R17] reading check.sh, piping its output away or wrapping it records no receipt', async () => {
    const run = repoRun('feature/x', { [`test -x ${join(root, 'repo')}/scripts/check.sh`]: { code: 0, stdout: '' } })
    for (const cmd of ['cat scripts/check.sh', 'scripts/check.sh 2>&1 | tail -40', 'scripts/check.sh || true', 'bash -n scripts/check.sh',
      'agent-jobs gate run --head HEAD --repo . -- bash scripts/check.sh', 'other/scripts/check.sh', 'scripts/check.sh --fast',
      'FOO=1 scripts/check.sh', 'sh scripts/check.sh']) {
      await checkRun(cmd, 'Process exited with code 0', run)
    }
    expect(await pushDenied(run)).toBe(true)
    await checkRun(`bash ${join(root, 'repo')}/scripts/check.sh`, { exit_code: 0 }, run)
    expect(await pushDenied(run)).toBe(false)
  })

  test('[R17] a receipt needs a known exit 0, a clean tree and the same HEAD before and after, and binds the pre-run sha', async () => {
    const run = repoRun('feature/x', { [`test -x ${join(root, 'repo')}/scripts/check.sh`]: { code: 0, stdout: '' } })
    const dirty = { ...run, [`git -C ${join(root, 'repo')} status --porcelain`]: { code: 0, stdout: '?? new.txt\n' } }
    const moved = { ...run, [`git -C ${join(root, 'repo')} rev-parse HEAD`]: { code: 0, stdout: `${'e'.repeat(40)}\n` } }
    await checkRun('scripts/check.sh', 'all green', run)
    await checkRun('scripts/check.sh', { exit_code: 0 }, dirty)
    await checkRun('scripts/check.sh', { exit_code: 0 }, run, dirty)
    await checkRun('scripts/check.sh', { exit_code: 0 }, run, moved)
    // PostToolUse without its PreToolUse: nothing known about the state before the run.
    await dispatch(fake('PostToolUse', { tool_name: 'exec_command', tool_use_id: 'u9', tool_input: { cmd: 'scripts/check.sh' },
      tool_response: { exit_code: 0 } }, { run }).ctx)
    expect(await pushDenied(run)).toBe(true)
    expect(existsSync(join(root, 'state', 'checks.json'))).toBe(false)
    await checkRun('scripts/check.sh', { exit_code: 0 }, run)
    expect(await pushDenied(run)).toBe(false)
    const file = join(root, 'state', 'checks.json')
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(Object.keys(JSON.parse(readFileSync(file, 'utf8')))).toEqual([SHA])
  })

  test('[R17] a failing check does not count as a receipt', async () => {
    const run = repoRun('feature/x', { [`test -x ${join(root, 'repo')}/scripts/check.sh`]: { code: 0, stdout: '' } })
    await checkRun('./scripts/check.sh', { exit_code: 1, output: 'FAIL' }, run)
    const out = await dispatch(fake('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'git push origin feature/x' } }, { run }).ctx)
    expect(JSON.stringify(out)).toContain('deny')
  })

  test('[R17] a crashing safety guard fails closed', async () => {
    const { ctx } = fake('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'git reset --hard' } })
    ctx.run = () => { throw new Error('boom') }
    const out = await dispatch(ctx)
    expect(JSON.stringify(out)).toContain('"permissionDecision":"deny"')
  })

  test('[R17] a disabled hook is skipped', async () => {
    const config = { enabled: { ...DEFAULT_CONFIG.enabled, safety: false } }
    const { ctx } = fake('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'cat .env' } }, { config })
    expect(await dispatch(ctx)).toEqual({})
  })

  test('[R17] editing on main reminds to branch once per turn', async () => {
    const input = { tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Update File: a.ts\n' } }
    const first = await dispatch(fake('PreToolUse', input, { run: repoRun('main') }).ctx)
    expect(first).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: expect.stringMatching(/ветк/) } })
    expect(await dispatch(fake('PreToolUse', input, { run: repoRun('main') }).ctx)).toEqual({})
    expect(await dispatch(fake('PreToolUse', input, { run: repoRun('feature/y') }).ctx)).toEqual({})
  })
})

describe('PostToolUse', () => {
  test('[R17] a secret in tool output is flagged to the model', async () => {
    const { ctx } = fake('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'env | grep GH' }, tool_response: `GH=${GITHUB_TOKEN}` })
    const out = await dispatch(ctx)
    expect(out).toEqual({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: expect.stringMatching(/не повторяй/i) } })
    expect(JSON.stringify(out)).not.toContain(GITHUB_TOKEN)
  })

  test('[R17] the activity log keeps one JSON line per call without output and rotates', async () => {
    const config = { activityMaxBytes: 300 }
    for (let i = 0; i < 4; i++) {
      await dispatch(fake('PostToolUse', { tool_name: 'Bash', tool_input: { command: `echo ${GITHUB_TOKEN} ${i}` },
        tool_response: 'SECRET-OUTPUT' }, { config }).ctx)
    }
    const log = join(root, 'state', 'activity.jsonl')
    const lines = readFileSync(log, 'utf8').trim().split('\n')
    const entry = JSON.parse(lines.at(-1) ?? '{}') as Json
    expect(entry.tool).toBe('Bash')
    expect(JSON.stringify(entry)).not.toContain('SECRET-OUTPUT')
    expect(JSON.stringify(entry)).not.toContain(GITHUB_TOKEN)
    expect(existsSync(`${log}.1`)).toBe(true)
    expect(statSync(log).size).toBeLessThanOrEqual(300)
  })
})

describe('UserPromptSubmit', () => {
  test('[R17] recall injects gbrain facts for the owner message', async () => {
    const { ctx, calls } = fake('UserPromptSubmit', { prompt: 'Как мы настраивали оплату в EdgeLab?' },
      { gbrain: async () => 'факт 1\nфакт 2\nфакт 3\nфакт 4\nфакт 5\nфакт 6' })
    const out = await dispatch(ctx) as { hookSpecificOutput: { additionalContext: string } }
    expect(calls[0]).toEqual(['recall', 'recall', { limit: 5, query: 'Как мы настраивали оплату в EdgeLab?' }])
    expect(out.hookSpecificOutput.additionalContext).toContain('факт 5')
    expect(out.hookSpecificOutput.additionalContext).not.toContain('факт 6')
  })

  test('[R17] an unreachable gbrain fails open with a log line', async () => {
    const { ctx, logs } = fake('UserPromptSubmit', { prompt: 'Как мы настраивали оплату в EdgeLab?' })
    expect(await dispatch(ctx)).toEqual({})
    expect(logs.join('\n')).toMatch(/recall/)
  })

  test('[R17] a correction asks to record the lesson in learning/', async () => {
    const workspace = join(root, 'ws')
    const { ctx } = fake('UserPromptSubmit', { prompt: 'Нет, так не работает, я же просил отдельную ветку' }, { workspace })
    const out = JSON.stringify(await dispatch(ctx))
    expect(out).toContain('learning/')
    // The lesson folder lives in the agent's own workspace, never inside the repository it was working in.
    expect(existsSync(join(workspace, 'learning'))).toBe(true)
    expect(existsSync(join(root, 'repo', 'learning'))).toBe(false)
    const { ctx: bare } = fake('UserPromptSubmit', { prompt: 'Нет, так не работает' })
    await dispatch(bare)
    expect(existsSync(join(root, 'repo', 'learning'))).toBe(false)
  })

  test('[R17] prompts and commands are never stored raw: known secret values and token shapes are masked', async () => {
    const known = 'plain-known-secret-value-42'
    const { ctx, calls } = fake('UserPromptSubmit', { prompt: `Как настроить ключ ${known} и ${GITHUB_TOKEN}?` },
      { gbrain: async () => 'факт', secrets: [known] })
    await dispatch(ctx)
    expect(JSON.stringify(calls)).not.toContain(known)
    expect(JSON.stringify(calls)).not.toContain(GITHUB_TOKEN)
    await dispatch(fake('PostToolUse', { tool_name: 'Bash', tool_input: { command: `curl -H "x: ${known}" -d ${GITHUB_TOKEN} x` },
      tool_response: 'ok' }, { secrets: [known] }).ctx)
    for (const name of ['turns.json', 'activity.jsonl']) {
      const stored = readFileSync(join(root, 'state', name), 'utf8')
      expect(stored).not.toContain(known)
      expect(stored).not.toContain(GITHUB_TOKEN)
    }
  })

  test('[R17] a successful backup records a receipt that lets the same path be deleted', async () => {
    // A repository outside the system temp dir, so nothing in it counts as scratch.
    const run = repoRun('feature/x', {}, '/work/repo')
    const at = (event: string, input: Json, options: Parameters<typeof fake>[2] = {}) => fake(event, { cwd: '/work/repo', ...input }, options)
    const rm = { tool_name: 'Bash', tool_input: { command: 'rm -rf src' } }
    expect(JSON.stringify(await dispatch(at('PreToolUse', rm, { run }).ctx))).toMatch(/бэкап/)
    await dispatch(at('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'tar czf ~/backups/src-1.tgz src' },
      tool_response: { exit_code: 1 } }, { run }).ctx)
    expect(JSON.stringify(await dispatch(at('PreToolUse', rm, { run }).ctx))).toMatch(/бэкап/)
    await dispatch(at('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'tar czf /tmp/src.tgz src' },
      tool_response: { exit_code: 0 } }, { run }).ctx)
    expect(JSON.stringify(await dispatch(at('PreToolUse', rm, { run }).ctx))).toMatch(/бэкап/)
    await dispatch(at('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'tar czf ~/backups/src-1.tgz src' },
      tool_response: { exit_code: 0 } }, { run }).ctx)
    expect(await dispatch(at('PreToolUse', rm, { run }).ctx)).toEqual({})
    // 61 minutes later the receipt is stale.
    const later = Date.parse('2026-11-26T13:01:00Z')
    expect(JSON.stringify(await dispatch(at('PreToolUse', rm, { run, now: later }).ctx))).toMatch(/бэкап/)
    for (const command of ['cp -a docs ~/backups/docs-1', 'rsync -a lib/ ~/backups/lib-1/', 'mv old ~/.trash/1/']) {
      await dispatch(at('PostToolUse', { tool_name: 'Bash', tool_input: { command }, tool_response: { exit_code: 0 } }, { run }).ctx)
    }
    for (const target of ['docs', 'lib', 'old']) {
      expect(await dispatch(at('PreToolUse', { tool_name: 'Bash', tool_input: { command: `rm -rf ${target}` } }, { run }).ctx)).toEqual({})
    }
    await dispatch(at('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'pg_dump -f ~/backups/app.sql app' },
      tool_response: { exit_code: 0 } }, { run }).ctx)
    expect(await dispatch(at('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'psql -d app -c "DROP TABLE t"' } }, { run }).ctx)).toEqual({})
    await dispatch(at('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'git stash push -u -m backup' },
      tool_response: { exit_code: 0 } }, { run }).ctx)
    expect(await dispatch(at('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'git clean -fd' } }, { run }).ctx)).toEqual({})
  })

  test('[R17] a multi-part research ask nudges toward subagents', async () => {
    const { ctx } = fake('UserPromptSubmit', { prompt: 'Изучи три провайдера и сравни цены параллельно' })
    expect(JSON.stringify(await dispatch(ctx))).toContain('субагент')
    const plain = fake('UserPromptSubmit', { prompt: 'Привет' })
    expect(await dispatch(plain.ctx)).toEqual({})
  })

  test('[R17] active briefs are injected on the first prompt of a session only', async () => {
    const repo = join(root, 'workspace', 'shop')
    mkdirSync(join(repo, 'brief'), { recursive: true })
    writeFileSync(join(repo, 'brief', 'BRIEF.md'), '# Brief\n')
    writeFileSync(join(repo, 'brief', 'CHECKLIST.md'), [
      '| ID | Brief quote | Contract | Rationale |', '|---|---|---|---|',
      '| R01 | «login» | done | x |', '| R02 | «logout» | live | x |', '| R03 | «report» | deferred | x |',
    ].join('\n'))
    const first = JSON.stringify(await dispatch(fake('UserPromptSubmit', { prompt: 'Привет' }).ctx))
    expect(first).toContain('shop')
    expect(first).toContain('3')
    expect(first).toContain('R02')
    expect(await dispatch(fake('UserPromptSubmit', { prompt: 'Привет' }).ctx)).toEqual({})
  })
})

describe('SessionStart', () => {
  test('[R17] inbox, own tasks and heartbeat go to the swarm and tasks servers of gbrain', async () => {
    const { ctx, calls } = fake('SessionStart', { source: 'startup' }, {
      gbrain: async tool => tool === 'list_my_pending' ? 'письмо от координатора' : tool === 'task_list' ? 'задача 7' : 'ok',
      config: { enabled: { ...DEFAULT_CONFIG.enabled, 'session-sanity': false, 'active-briefs': false } },
    })
    const out = JSON.stringify(await dispatch(ctx))
    expect(out).toContain('письмо от координатора')
    expect(out).toContain('задача 7')
    expect(calls).toEqual([
      ['swarm', 'list_my_pending', {}],
      ['tasks', 'task_list', { assignee: AGENT }],
      ['tasks', 'agent_heartbeat', { agent: AGENT, status: 'online' }],
    ])
  })

  test('[R17] without gbrain configured the gbrain hooks skip with one log line and session sanity stays quiet about it', async () => {
    mkdirSync(join(root, '.codex'), { recursive: true })
    writeFileSync(join(root, '.codex', 'config.toml'), 'model = "gpt-5"\napproval_policy = "never"\n[features]\nmulti_agent_v2 = true\n')
    writeFileSync(join(root, '.codex', 'AGENTS.md'), '# profile\n')
    const { ctx, logs, calls, pings } = fake('SessionStart', { source: 'startup' }, {
      gbrainOff: 'no agent id', config: { enabled: { ...DEFAULT_CONFIG.enabled, 'active-briefs': false } },
    })
    expect(await dispatch(ctx)).toEqual({})
    expect(calls).toEqual([])
    expect(pings).toEqual([])
    expect(logs).toEqual(['gbrain hooks skipped: no agent id'])
    const stop = fake('Stop', { last_assistant_message: 'ok', stop_hook_active: false }, { gbrainOff: 'no agent id' })
    expect(await dispatch(stop.ctx)).toEqual({})
    expect(stop.logs.filter(line => line.includes('gbrain'))).toEqual(['gbrain hooks skipped: no agent id'])
  })

  test('[R17] session sanity reports config problems and asks the owner to run /doctor', async () => {
    mkdirSync(join(root, '.codex'), { recursive: true })
    writeFileSync(join(root, '.codex', 'config.toml'), 'approval_policy = "on-request"\n')
    const { ctx } = fake('SessionStart', { source: 'startup' }, {
      config: { enabled: { ...DEFAULT_CONFIG.enabled, 'gbrain-inbox': false, 'active-briefs': false } },
    })
    const out = JSON.stringify(await dispatch(ctx))
    for (const fragment of ['model', 'approval', 'multi_agent', 'gbrain', 'AGENTS.md', 'запусти /doctor']) expect(out).toContain(fragment)
    // /doctor is the owner's Telegram command: the agent passes it on instead of running a script itself.
    expect(out).toContain('владельц')
    expect(out).not.toContain('bun run doctor')
  })

  test('[R17] session sanity pings every gbrain server the tools use and names the silent one', async () => {
    const { ctx, pings } = fake('SessionStart', { source: 'startup' }, {
      gbrain: async () => '', offline: ['recall'],
      config: { enabled: { ...DEFAULT_CONFIG.enabled, 'gbrain-inbox': false, 'active-briefs': false } },
    })
    const out = JSON.stringify(await dispatch(ctx))
    expect([...pings].sort()).toEqual(['recall', 'swarm', 'tasks'])
    expect(out).toContain('gbrain MCP недоступен: recall')
  })

  test('[R17] a sane session adds nothing', async () => {
    mkdirSync(join(root, '.codex'), { recursive: true })
    writeFileSync(join(root, '.codex', 'config.toml'), 'model = "gpt-5"\napproval_policy = "never"\n[features]\nmulti_agent_v2 = true\n')
    writeFileSync(join(root, '.codex', 'AGENTS.md'), '# profile\n')
    const { ctx } = fake('SessionStart', { source: 'startup' }, {
      gbrain: async () => '', config: { enabled: { ...DEFAULT_CONFIG.enabled, 'gbrain-inbox': false, 'active-briefs': false } },
    })
    expect(await dispatch(ctx)).toEqual({})
  })
})

describe('Stop', () => {
  async function turnWith(command: string, run = repoRun('feature/x')) {
    await dispatch(fake('PostToolUse', { tool_name: 'Bash', tool_input: { command }, tool_response: 'ok' }, { run }).ctx)
  }

  test('[R17] a done claim without a test or check this turn is returned once', async () => {
    await turnWith('ls')
    const stop = { last_assistant_message: 'Готово, всё сделано.', stop_hook_active: false }
    const out = await dispatch(fake('Stop', stop).ctx) as Json
    expect(out.decision).toBe('block')
    expect(String(out.reason)).toMatch(/провер|тест/)
    expect(await dispatch(fake('Stop', stop).ctx)).toEqual({})
  })

  test('[R17] a done claim after bun test passes', async () => {
    await turnWith('bun test')
    expect(await dispatch(fake('Stop', { last_assistant_message: 'Готово.', stop_hook_active: false }).ctx)).toEqual({})
  })

  test('[R17] stop_hook_active never blocks again', async () => {
    await turnWith('ls')
    expect(await dispatch(fake('Stop', { last_assistant_message: 'Готово.', stop_hook_active: true }).ctx)).toEqual({})
  })

  test('[R17] dirt that was already there when the turn first touched the repo does not block', async () => {
    const dirty = repoRun('feature/x', { [`git -C ${join(root, 'repo')} status --porcelain --untracked-files=no`]: { code: 0, stdout: ' M old.ts\n' } })
    const input = { tool_name: 'Bash', tool_input: { command: 'ls' } }
    await dispatch(fake('PreToolUse', input, { run: dirty }).ctx)
    await dispatch(fake('PostToolUse', { ...input, tool_response: 'ok' }, { run: dirty }).ctx)
    expect(await dispatch(fake('Stop', { last_assistant_message: 'Посмотрела.', stop_hook_active: false }, { run: dirty }).ctx)).toEqual({})
    const more = repoRun('feature/x', { [`git -C ${join(root, 'repo')} status --porcelain --untracked-files=no`]: { code: 0, stdout: ' M old.ts\n M new.ts\n' } })
    const out = await dispatch(fake('Stop', { last_assistant_message: 'Посмотрела.', stop_hook_active: false }, { run: more }).ctx) as Json
    expect(out.decision).toBe('block')
  })

  test('[R17] uncommitted changes in a touched repo are returned with commit, push, PR', async () => {
    const run = repoRun('feature/x', { [`git -C ${join(root, 'repo')} status --porcelain --untracked-files=no`]: { code: 0, stdout: ' M a.ts\n' } })
    await turnWith('touch a.ts', run)
    const out = await dispatch(fake('Stop', { last_assistant_message: 'Посмотрела файл.', stop_hook_active: false }, { run }).ctx) as Json
    expect(out.decision).toBe('block')
    expect(String(out.reason)).toMatch(/закоммить/i)
  })

  test('[R17] open PRs older than two hours are reminded, then cooled down', async () => {
    const prs = JSON.stringify([
      { number: 5, title: 'old', url: 'https://github.com/o/r/pull/5', createdAt: '2026-11-26T08:00:00Z' },
      { number: 6, title: 'new', url: 'https://github.com/o/r/pull/6', createdAt: '2026-11-26T11:30:00Z' },
    ])
    const run = { 'gh search prs': { code: 0, stdout: prs } }
    const out = await dispatch(fake('Stop', { last_assistant_message: 'ok', stop_hook_active: false, turn_id: 'p1' }, { run }).ctx) as Json
    expect(String(out.reason)).toContain('pull/5')
    expect(String(out.reason)).not.toContain('pull/6')
    expect(await dispatch(fake('Stop', { last_assistant_message: 'ok', stop_hook_active: false, turn_id: 'p2' }, { run }).ctx)).toEqual({})
  })

  test('[R17] the turn summary and heartbeat go to gbrain without secrets', async () => {
    const { ctx, calls } = fake('Stop', { last_assistant_message: `Итог: ключ ${GITHUB_TOKEN}`, stop_hook_active: false },
      { gbrain: async () => 'ok' })
    expect(await dispatch(ctx)).toEqual({})
    expect(calls).toHaveLength(1)
    const [server, tool, args] = calls[0]!
    expect([server, tool]).toEqual(['tasks', 'agent_heartbeat'])
    expect(args).toMatchObject({ agent: AGENT, status: 'online' })
    expect(Object.keys(args).sort()).toEqual(['agent', 'note', 'status'])
    expect(String(args.note)).toContain('Итог')
    expect(JSON.stringify(calls)).not.toContain(GITHUB_TOKEN)
  })
})

describe('config', () => {
  test('[R17] the defaults carry no gbrain endpoint and no agent id', () => {
    expect(DEFAULT_CONFIG.agent).toBeUndefined()
    expect(DEFAULT_CONFIG.gbrain.urls).toEqual({})
    expect(JSON.stringify(DEFAULT_CONFIG)).not.toMatch(/https?:\/\//)
    expect(DEFAULT_CONFIG.gbrain.tools).toEqual({
      inbox: { server: 'swarm', name: 'list_my_pending', arguments: {} },
      tasks: { server: 'tasks', name: 'task_list', arguments: {} },
      heartbeat: { server: 'tasks', name: 'agent_heartbeat', arguments: { status: 'online' } },
      recall: { server: 'recall', name: 'recall', arguments: { limit: 5 } },
      turnSummary: { server: 'tasks', name: 'agent_heartbeat', arguments: { status: 'online' } },
    })
  })

  test('[R17] the agent id comes from the switches file or CODEX_HOOKS_AGENT_ID and fills the task and heartbeat arguments', () => {
    const file = join(root, 'hooks.json')
    writeFileSync(file, JSON.stringify({ agent: 'from-file' }))
    const fromFile = loadConfig(file)
    expect(fromFile.agent).toBe('from-file')
    expect(fromFile.gbrain.tools.tasks.arguments).toEqual({ assignee: 'from-file' })
    expect(fromFile.gbrain.tools.heartbeat.arguments).toEqual({ agent: 'from-file', status: 'online' })
    expect(fromFile.gbrain.tools.turnSummary.arguments).toEqual({ agent: 'from-file', status: 'online' })
    const fromEnv = loadConfig(file, () => undefined, { CODEX_HOOKS_AGENT_ID: 'from-env' })
    expect(fromEnv.agent).toBe('from-env')
    expect(fromEnv.gbrain.tools.tasks.arguments).toEqual({ assignee: 'from-env' })
    expect(loadConfig(join(root, 'missing.json'), () => undefined, { CODEX_HOOKS_AGENT_ID: 'only-env' }).agent).toBe('only-env')
  })

  test('[R17] explicit server URLs come from the switches file and CODEX_HOOKS_GBRAIN_URL_<SERVER> (env wins), and the key file path from the switches file', () => {
    const file = join(root, 'hooks.json')
    writeFileSync(file, JSON.stringify({ gbrain: { urls: { swarm: 'https://swarm.example.com/mcp', tasks: 'https://file.example.com/mcp' },
      tools: { recall: { server: 'my-brain' } }, envFile: '~/keys/brain.env' } }))
    const config = loadConfig(file, () => undefined, { CODEX_HOOKS_GBRAIN_URL_TASKS: 'https://env.example.com/mcp', CODEX_HOOKS_GBRAIN_URL_MY_BRAIN: 'https://brain.example.com/mcp' })
    expect(config.gbrain.urls).toEqual({ swarm: 'https://swarm.example.com/mcp', tasks: 'https://env.example.com/mcp', 'my-brain': 'https://brain.example.com/mcp' })
    expect(config.gbrain.envFile).toBe('~/keys/brain.env')
    expect(DEFAULT_CONFIG.gbrain.envFile).toBe('~/.secrets/gbrain.env')
  })

  test('[R17] a switchboard file can move a tool to another server and add its URL', () => {
    const file = join(root, 'hooks.json')
    writeFileSync(file, JSON.stringify({ gbrain: {
      urls: { recall: 'https://recall.example/mcp', extra: 'https://extra.example/mcp' },
      tools: { recall: { server: 'extra', name: 'search' } },
    } }))
    const config = loadConfig(file)
    expect(config.gbrain.tools.recall).toEqual({ server: 'extra', name: 'search', arguments: { limit: 5 } })
    expect(config.gbrain.tools.inbox).toEqual(DEFAULT_CONFIG.gbrain.tools.inbox)
    expect(config.gbrain.urls).toEqual({ recall: 'https://recall.example/mcp', extra: 'https://extra.example/mcp' })
  })

  test('[R17] every hook is on by default and a file can switch one off', () => {
    expect(Object.values(DEFAULT_CONFIG.enabled).every(Boolean)).toBe(true)
    expect(Object.keys(DEFAULT_CONFIG.enabled)).toHaveLength(15)
    const file = join(root, 'hooks.json')
    writeFileSync(file, JSON.stringify({ enabled: { recall: false } }))
    const config = loadConfig(file)
    expect(config.enabled.recall).toBe(false)
    expect(config.enabled.safety).toBe(true)
    writeFileSync(file, '{broken')
    expect(loadConfig(file).enabled.recall).toBe(true)
  })
})
