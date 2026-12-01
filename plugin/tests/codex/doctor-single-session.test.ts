import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DISPATCHER_HEADING, DISPATCHER_HEADING_RU, singleSessionProblems } from '../../src/codex/doctor-command.js'

// Single session S3: /doctor warns (never fails) when the main thread cannot act as a dispatcher.

function withHomes(run: (codexHome: string, workspace: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'krot-doctor-dispatch-'))
  const codexHome = join(root, 'codex')
  const workspace = join(root, 'workspace')
  mkdirSync(codexHome)
  mkdirSync(workspace)
  try { run(codexHome, workspace) } finally { rmSync(root, { recursive: true, force: true }) }
}

// The recommended table (docs/research/codex-steer-subagents.md 5.1): v2 on, plus the dispatcher rule as the
// multi-agent developer message that replaces Codex's default «spawn only when asked».
const table = '[features.multi_agent_v2]\nenabled = true\nmulti_agent_mode_hint_text = """\nYou are a dispatcher.\nDelegate.\n"""\n'
const rule = DISPATCHER_HEADING + '\nКороткий вопрос: отвечаю сам. Задача дольше минуты: субагент.\n'

test('[R03] S3: no warning when the multi_agent_v2 table with the hint text is on and AGENTS.md has the dispatcher rule', () => withHomes((codexHome, workspace) => {
  writeFileSync(join(codexHome, 'config.toml'), 'model = "gpt-5"\n\n[features]\ngoals = true\n\n' + table)
  writeFileSync(join(workspace, 'AGENTS.md'), '# Agent\n\n' + rule)
  expect(singleSessionProblems({ codexHome, workspace })).toEqual([])
}))

test('S3: a config without the feature, or with it off, gets one warning with the fix', () => withHomes((codexHome, workspace) => {
  writeFileSync(join(workspace, 'AGENTS.md'), rule)
  for (const config of [undefined, 'model = "gpt-5"\n', '[features]\nmulti_agent_v2 = false\n',
    '[features]\n# multi_agent_v2 = true\n', '[other]\nmulti_agent_v2 = true\n']) {
    if (config === undefined) rmSync(join(codexHome, 'config.toml'), { force: true })
    else writeFileSync(join(codexHome, 'config.toml'), config)
    const problems = singleSessionProblems({ codexHome, workspace })
    expect(problems).toHaveLength(1)
    expect(problems[0]!.text).toContain('multi_agent_v2')
    expect(problems[0]!.fix).toContain('[features.multi_agent_v2]')
    expect(problems[0]!.urgent).toBeUndefined()
  }
  // The bare and dotted forms switch v2 on but carry no dispatcher hint text: one hint warning each.
  for (const config of ['features.multi_agent_v2 = true\n', '[features]\nmulti_agent_v2 = true\n']) {
    writeFileSync(join(codexHome, 'config.toml'), config)
    const problems = singleSessionProblems({ codexHome, workspace })
    expect(problems).toHaveLength(1)
    expect(problems[0]!.text).toContain('multi_agent_mode_hint_text')
  }
}))

test('S3: an AGENTS.md without the dispatcher rule (workspace or CODEX_HOME) gets one warning', () => withHomes((codexHome, workspace) => {
  writeFileSync(join(codexHome, 'config.toml'), table)
  writeFileSync(join(workspace, 'AGENTS.md'), '# Agent\n\nNo rule here.\n')
  const problems = singleSessionProblems({ codexHome, workspace })
  expect(problems).toHaveLength(1)
  expect(problems[0]!.text).toContain('AGENTS.md')
  expect(problems[0]!.fix).toContain(DISPATCHER_HEADING)
  // The global AGENTS.md in CODEX_HOME is read by Codex too.
  writeFileSync(join(codexHome, 'AGENTS.md'), rule)
  expect(singleSessionProblems({ codexHome, workspace })).toEqual([])
}))

test('S3 pass 2: the Russian dispatcher heading of the owner\'s AGENTS.md counts as the rule too', () => withHomes((codexHome, workspace) => {
  writeFileSync(join(codexHome, 'config.toml'), table)
  writeFileSync(join(workspace, 'AGENTS.md'), '# Тиранда\n\n' + DISPATCHER_HEADING_RU +
    '\n\nКороткий вопрос: отвечаю сама. Задача дольше минуты: поручаю субагенту (`spawn_agent`).\n')
  expect(DISPATCHER_HEADING_RU).toBe('## Основной диалог: диспетчер')
  expect(singleSessionProblems({ codexHome, workspace })).toEqual([])
}))

test('S3 pass 2: the table without the hint text, or switched off, gets the matching warning', () => withHomes((codexHome, workspace) => {
  writeFileSync(join(workspace, 'AGENTS.md'), rule)
  writeFileSync(join(codexHome, 'config.toml'), '[features.multi_agent_v2]\nenabled = true\nmax_concurrent_threads_per_session = 4\n')
  const missing = singleSessionProblems({ codexHome, workspace })
  expect(missing).toHaveLength(1)
  expect(missing[0]!.text).toContain('multi_agent_mode_hint_text')
  expect(missing[0]!.fix).toContain('[features.multi_agent_v2]')
  expect(missing[0]!.urgent).toBeUndefined()
  // An empty hint is no hint.
  writeFileSync(join(codexHome, 'config.toml'), '[features.multi_agent_v2]\nenabled = true\nmulti_agent_mode_hint_text = ""\n')
  expect(singleSessionProblems({ codexHome, workspace })[0]!.text).toContain('multi_agent_mode_hint_text')
  writeFileSync(join(codexHome, 'config.toml'), table.replace('enabled = true', 'enabled = false'))
  const off = singleSessionProblems({ codexHome, workspace })
  expect(off).toHaveLength(1)
  expect(off[0]!.text).toContain('multi_agent_v2')
  expect(off[0]!.text).not.toContain('multi_agent_mode_hint_text')
}))

test('S3 pass 2: the bare line next to the table is a config Codex cannot parse: one warning says to remove it', () => withHomes((codexHome, workspace) => {
  writeFileSync(join(workspace, 'AGENTS.md'), rule)
  writeFileSync(join(codexHome, 'config.toml'), '[features]\nmulti_agent_v2 = true\n\n' + table)
  const problems = singleSessionProblems({ codexHome, workspace })
  expect(problems).toHaveLength(1)
  expect(problems[0]!.text).toContain('дважды')
  expect(problems[0]!.fix).toContain('multi_agent_v2 = true')
}))

test('S3 pass 2: the shipped example config passes the check and its hint stays under the 400-token cut', () => withHomes((codexHome, workspace) => {
  const example = readFileSync(join(import.meta.dir, '..', '..', '..', 'examples', 'codex-config.example.toml'), 'utf8')
  writeFileSync(join(codexHome, 'config.toml'), example)
  writeFileSync(join(workspace, 'AGENTS.md'), rule)
  expect(singleSessionProblems({ codexHome, workspace })).toEqual([])
  const hint = /multi_agent_mode_hint_text = """\n([\s\S]*?)"""/u.exec(example)?.[1] ?? ''
  // Codex cuts the text at 400 tokens; about 4 characters per token for English text.
  expect(hint.length).toBeGreaterThan(200)
  expect(hint.length / 4).toBeLessThan(400)
  // The owner wants the main session free: the hint never tells the root turn to wait for its children.
  expect(hint).toContain('spawn_agent')
  expect(hint).toMatch(/do not wait/iu)
  // The bare line must not be there next to the table.
  expect(example).not.toMatch(/^multi_agent_v2\s*=/mu)
}))

test('review doctor-command.ts:411 the dispatcher heading alone is no rule: its section must tell the agent to delegate', () => withHomes((codexHome, workspace) => {
  writeFileSync(join(codexHome, 'config.toml'), table)
  for (const agents of [
    '# Agent\n\n' + DISPATCHER_HEADING + '\n',
    '# Agent\n\n' + DISPATCHER_HEADING_RU + '\n\n## Другое\n\nСубагенты здесь ни при чём? Нет, это другой раздел.\n',
    '# Agent\n\n' + DISPATCHER_HEADING + '\n\nTBD.\n',
  ]) {
    writeFileSync(join(workspace, 'AGENTS.md'), agents)
    const problems = singleSessionProblems({ codexHome, workspace })
    expect([agents, problems.map(problem => problem.text.includes('AGENTS.md'))]).toEqual([agents, [true]])
  }
  // The full templates count.
  const english = readFileSync(join(import.meta.dir, '../../../examples/AGENTS.example.md'), 'utf8')
  writeFileSync(join(workspace, 'AGENTS.md'), english)
  expect(singleSessionProblems({ codexHome, workspace })).toEqual([])
}))
