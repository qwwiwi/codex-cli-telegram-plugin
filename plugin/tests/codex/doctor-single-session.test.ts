import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DISPATCHER_HEADING, singleSessionProblems } from '../../src/codex/doctor-command.js'

// Single session S3: /doctor warns (never fails) when the main thread cannot act as a dispatcher.

function withHomes(run: (codexHome: string, workspace: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'krot-doctor-dispatch-'))
  const codexHome = join(root, 'codex')
  const workspace = join(root, 'workspace')
  mkdirSync(codexHome)
  mkdirSync(workspace)
  try { run(codexHome, workspace) } finally { rmSync(root, { recursive: true, force: true }) }
}

const rule = DISPATCHER_HEADING + '\nКороткий вопрос: отвечаю сам. Задача дольше минуты: субагент.\n'

test('S3: no warning when multi_agent_v2 is on and the live AGENTS.md has the dispatcher rule', () => withHomes((codexHome, workspace) => {
  writeFileSync(join(codexHome, 'config.toml'), 'model = "gpt-5"\n\n[features]\nmulti_agent_v2 = true\n')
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
    expect(problems[0]!.fix).toContain('multi_agent_v2 = true')
    expect(problems[0]!.urgent).toBeUndefined()
  }
  // The dotted form at the top level counts too.
  writeFileSync(join(codexHome, 'config.toml'), 'features.multi_agent_v2 = true\n')
  expect(singleSessionProblems({ codexHome, workspace })).toEqual([])
}))

test('S3: an AGENTS.md without the dispatcher rule (workspace or CODEX_HOME) gets one warning', () => withHomes((codexHome, workspace) => {
  writeFileSync(join(codexHome, 'config.toml'), '[features]\nmulti_agent_v2 = true\n')
  writeFileSync(join(workspace, 'AGENTS.md'), '# Agent\n\nNo rule here.\n')
  const problems = singleSessionProblems({ codexHome, workspace })
  expect(problems).toHaveLength(1)
  expect(problems[0]!.text).toContain('AGENTS.md')
  expect(problems[0]!.fix).toContain(DISPATCHER_HEADING)
  // The global AGENTS.md in CODEX_HOME is read by Codex too.
  writeFileSync(join(codexHome, 'AGENTS.md'), rule)
  expect(singleSessionProblems({ codexHome, workspace })).toEqual([])
}))
