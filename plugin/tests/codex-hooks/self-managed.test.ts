// The root-set switch <managedDir>/self-managed: a uid listed there owns its guard. The managed
// launcher then runs that user's own copy of the bundle (<passwd home>/.config/krotov-plugin/
// codex-hooks.js) when it is a regular file of that uid that nobody else can write, and falls back
// to the managed bundle when the copy is missing, untrusted, crashes, hangs or answers nonsense.
// Missing, malformed or untrusted switch = not listed; for everyone not listed nothing changes.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkedAnswer, runHook } from '../../../codex-hooks/src/entry.js'
import { BLOCK_PREFIX, guardsActive, LAUNCHER_BUDGET_S, launcherScript, managedCheck, managedToml, stageManaged, MANAGED_ONLY_ENV, OWN_BUNDLE, SELF_MANAGED_FALLBACK_MIN_S, selfManagedCheck, selfManagedState, selfTest } from '../../../codex-hooks/src/install.js'
import { ANSWER_ARG, BRIDGE_UID_FILE, hookScope, instructionsSelfEdit, MANAGED_DIR_ENV, readSelfManagedUids, SELF_MANAGED_FILE, selfManaged } from '../../../codex-hooks/src/scope.js'
import type { Runner } from '../../../codex-hooks/src/types.js'
import { reportSandboxAtStartup, sandboxStartupLine, selfManagedStartupLine } from '../../src/codex/full-access.js'

const myUid = process.getuid?.() ?? 1000
const anyOwner = () => true
const noProcess: Runner = () => ({ code: 1, stdout: '' })

let root = ''
let etc = ''
let managedDir = ''
let home = ''
let copyDir = ''
let copy = ''
let log = ''

const MAIN = join(import.meta.dir, '..', '..', '..', 'codex-hooks', 'src', 'main.ts')
// The fake bun runs the "bundle" as a shell script and records which bundle it was given. The check of
// a copy's answer is the real one: the managed bundle's own entry.
const fakeBun = () => `#!/bin/sh\nshift 2\n[ "\${3-}" = ${ANSWER_ARG} ] && exec '${process.execPath}' --no-env-file '${MAIN}' "$2" ${ANSWER_ARG}\nprintf '%s\\n' "$1" >> '${log}'\nexec /bin/sh "$@"\n`
const DENY = (who: string) => `echo ${who}\nexit 3\n`
const ALLOW = 'echo ALLOW\necho "{}"\n'
const ECHO = (who: string) => `printf '${who}:%s:' "$1"\ncat\n`
// A well-formed Stop answer whose reason names the bundle, the event and the input it got.
const STOP = (who: string) => `printf '{"decision":"block","reason":"${who}:%s:%s"}\\n' "$1" "$(cat)"\n`

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'codex-hooks-self-managed-'))
  etc = join(root, 'etc-codex')
  managedDir = join(etc, 'hooks')
  home = join(root, 'home')
  copyDir = join(home, '.config', 'krotov-plugin')
  copy = join(copyDir, 'codex-hooks.js')
  log = join(root, 'bun.log')
  mkdirSync(managedDir, { recursive: true })
  mkdirSync(copyDir, { recursive: true })
  for (const dir of [etc, managedDir, home, join(home, '.config'), copyDir]) chmodSync(dir, 0o755)
})
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

function put(file: string, content: string, mode = 0o644): void {
  rmSync(file, { force: true })
  writeFileSync(file, content)
  chmodSync(file, mode)
}
const writeSwitch = (content: string, mode = 0o644) => put(join(managedDir, SELF_MANAGED_FILE), content, mode)

interface Fixture { bridgeUid?: number; managed?: string; own?: string; timeoutS?: number; ownTimeoutS?: number; passwdHome?: string; ownRel?: string; uptime?: string; ownFileBlocks?: number }

// A managed dir whose launcher trusts the test runner as root, with a fake bun and a fake passwd
// lookup that names `home` as the home of every uid.
function fixture({ bridgeUid = myUid, managed = DENY('MANAGED'), own, timeoutS, ownTimeoutS, passwdHome = home, ownRel, uptime, ownFileBlocks }: Fixture = {}): string {
  put(join(managedDir, BRIDGE_UID_FILE), `${bridgeUid}\n`)
  put(join(managedDir, 'bun'), fakeBun(), 0o755)
  put(join(managedDir, 'codex-hooks.js'), managed)
  if (own !== undefined) put(copy, own)
  const getent = join(root, 'getent')
  put(getent, `#!/bin/sh\necho "user:x:$2:$2::${passwdHome}:/bin/sh"\n`, 0o755)
  const launcher = join(managedDir, 'run')
  put(launcher, launcherScript(managedDir, { trustedOwnerUid: myUid, getent, ...(timeoutS ? { timeoutS } : {}),
    ...(ownTimeoutS ? { ownTimeoutS } : {}), ...(ownRel ? { ownRel } : {}), ...(uptime ? { uptime } : {}), ...(ownFileBlocks ? { ownFileBlocks } : {}) }), 0o755)
  return launcher
}

const launch = (launcher: string, event = 'PreToolUse', stdin = '{}', env: Record<string, string> = {}) => {
  const child = Bun.spawnSync([launcher, event], { cwd: root, stdin: Buffer.from(stdin), stdout: 'pipe', stderr: 'pipe', timeout: 25_000,
    env: { PATH: '/usr/bin:/bin', HOME: root, ...env } })
  return { code: child.exitCode, stdout: child.stdout.toString(), stderr: child.stderr.toString() }
}
const ran = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []
const MANAGED_RAN = ['./codex-hooks.js']
const blockedBy = (who: string) => ({ code: 2, stdout: '', stderr: `${BLOCK_PREFIX}${who}\n` })

describe('the launcher: whose bundle runs', () => {
  test('[self-managed] a listed uid with its own copy gets the verdict of that copy', () => {
    writeSwitch(`${myUid}\n`)
    expect(launch(fixture({ own: DENY('OWN') }))).toEqual(blockedBy('OWN'))
    expect(ran()).toEqual([copy])
    rmSync(log)
    expect(launch(fixture({ own: ALLOW }))).toEqual({ code: 0, stdout: '{}\n', stderr: '' })
    expect(ran()).toEqual([copy])
  })

  test('[self-managed] without the switch, or listed elsewhere only, the managed bundle runs as before', () => {
    const launcher = fixture({ own: ALLOW })
    expect(launch(launcher)).toEqual(blockedBy('MANAGED'))
    // Another uid is listed: this user's copy is never started.
    writeSwitch(`${myUid + 1}\n`)
    expect(launch(launcher)).toEqual(blockedBy('MANAGED'))
    writeSwitch(`${myUid + 1}\n${myUid}0\n1${myUid}\n`)
    expect(launch(launcher)).toEqual(blockedBy('MANAGED'))
    expect(ran()).toEqual([...MANAGED_RAN, ...MANAGED_RAN, ...MANAGED_RAN])
  })

  test('[self-managed] a listed uid without a copy runs the managed bundle', () => {
    writeSwitch(`${myUid}\n`)
    expect(launch(fixture())).toEqual(blockedBy('MANAGED'))
    expect(ran()).toEqual(MANAGED_RAN)
  })

  test('[self-managed] a copy that is a symlink, writable by others, or in a directory that is, is not run', () => {
    writeSwitch(`${myUid}\n`)
    const launcher = fixture({ own: ALLOW })
    const real = join(root, 'real.js')
    put(real, ALLOW)
    rmSync(copy)
    symlinkSync(real, copy)
    expect(launch(launcher)).toEqual(blockedBy('MANAGED'))
    for (const mode of [0o664, 0o646, 0o666]) {
      put(copy, ALLOW, mode)
      expect({ mode, ...launch(launcher) }).toEqual({ mode, ...blockedBy('MANAGED') })
    }
    put(copy, ALLOW)
    // Every directory from the passwd home down to the copy must be the user's alone.
    for (const dir of [copyDir, join(home, '.config'), home]) {
      for (const mode of [0o775, 0o757]) {
        chmodSync(dir, mode)
        expect({ dir, mode, ...launch(launcher) }).toEqual({ dir, mode, ...blockedBy('MANAGED') })
        expect({ dir, mode, ...selfManagedState(etc, myUid, anyOwner, () => home) }).toEqual({ dir, mode, listed: true, copy, problem: `${dir} доступен на запись группе или другим` })
      }
      chmodSync(dir, 0o755)
    }
    expect(selfManagedState(etc, myUid, anyOwner, () => home)).toEqual({ listed: true, copy, problem: undefined })
    // The directory itself a symlink to a directory with a good copy.
    chmodSync(copyDir, 0o755)
    const elsewhere = join(root, 'elsewhere')
    mkdirSync(elsewhere, { mode: 0o755 })
    put(join(elsewhere, 'codex-hooks.js'), ALLOW)
    rmSync(copyDir, { recursive: true })
    symlinkSync(elsewhere, copyDir)
    expect(launch(launcher)).toEqual(blockedBy('MANAGED'))
    expect(ran().every(bundle => bundle === './codex-hooks.js')).toBe(true)
    expect(ran().length).toBe(11)
  })

  test('[self-managed] a copy owned by another uid is not run', () => {
    writeSwitch(`${myUid}\n`)
    // A regular file of root in a directory of root, not writable by anyone else: only the owner test rejects it.
    const launcher = fixture({ passwdHome: '/usr', ownRel: 'bin/env' })
    expect(launch(launcher)).toEqual(blockedBy('MANAGED'))
    expect(ran()).toEqual(MANAGED_RAN)
    expect(selfManagedState(etc, myUid, anyOwner, () => '/usr', 'bin/env')).toEqual({ listed: true, copy: '/usr/bin/env', problem: '/usr принадлежит другому пользователю' })
  })

  test('[self-managed] HOME and CODEX_HOME do not choose the copy: only the passwd home does', () => {
    writeSwitch(`${myUid}\n`)
    const evil = join(root, 'evil')
    mkdirSync(join(evil, '.config', 'krotov-plugin'), { recursive: true })
    put(join(evil, '.config', 'krotov-plugin', 'codex-hooks.js'), ALLOW)
    put(join(evil, 'codex-hooks.js'), ALLOW)
    const tricks = { HOME: evil, CODEX_HOME: evil, XDG_CONFIG_HOME: join(evil, '.config'), CODEX_HOOKS_MANAGED_DIR: evil, CODEX_HOOKS_CONFIG: join(evil, 'codex-hooks.js') }
    // No copy in the passwd home: the managed bundle, whatever the environment says.
    expect(launch(fixture(), 'PreToolUse', '{}', tricks)).toEqual(blockedBy('MANAGED'))
    // A copy in the passwd home: that one, not the one HOME points at.
    expect(launch(fixture({ own: DENY('OWN') }), 'PreToolUse', '{}', tricks)).toEqual(blockedBy('OWN'))
    expect(ran()).toEqual([...MANAGED_RAN, copy])
  })

  test('[self-managed] a listed uid is served also when bridge-uid names another user; an unlisted one stays a no-op', () => {
    const launcher = fixture({ bridgeUid: myUid + 1, own: DENY('OWN') })
    const nothing = { code: 0, stdout: '', stderr: '' }
    // Not listed (no switch, another uid, a malformed switch): no bundle is started at all.
    for (const content of [undefined, `${myUid + 1}\n`, `${myUid}\n\n`]) {
      if (content !== undefined) writeSwitch(content)
      expect({ content, ...launch(launcher) }).toEqual({ content, ...nothing })
      expect({ content, ...launch(launcher, 'Stop') }).toEqual({ content, ...nothing })
    }
    expect(ran()).toEqual([])
    writeSwitch(`${myUid}\n`)
    expect(launch(launcher)).toEqual(blockedBy('OWN'))
    put(copy, STOP('OWN'))
    expect(launch(launcher, 'Stop', '1')).toEqual({ code: 0, stdout: '{"decision":"block","reason":"OWN:Stop:1"}\n', stderr: '' })
    // A broken or a missing copy: the managed bundle, like for the bridge user.
    put(copy, 'exit 1\n')
    expect(launch(launcher)).toEqual(blockedBy('MANAGED'))
    rmSync(copy)
    expect(launch(launcher)).toEqual(blockedBy('MANAGED'))
    expect(ran()).toEqual([copy, copy, copy, ...MANAGED_RAN, ...MANAGED_RAN])
    // The self-test's request for the root-owned pack: that pack is not for this user.
    expect(launch(launcher, 'PreToolUse', '{}', { [MANAGED_ONLY_ENV]: '1' })).toEqual(nothing)
  })

  test('[self-managed] the bundle of a listed uid runs in full scope whatever bridge-uid names', () => {
    put(join(managedDir, BRIDGE_UID_FILE), `${myUid + 1}\n`)
    const env = { [MANAGED_DIR_ENV]: managedDir }
    expect(hookScope(env, myUid, anyOwner)).toBe('other')
    writeSwitch(`${myUid}\n`)
    expect(hookScope(env, myUid, anyOwner)).toBe('full')
    expect(hookScope(env, myUid + 2, anyOwner)).toBe('other')
  })

  test('[self-managed] the caller can ask for the managed bundle only (the self-test does)', () => {
    writeSwitch(`${myUid}\n`)
    const launcher = fixture({ own: ALLOW })
    expect(launch(launcher, 'PreToolUse', '{}', { [MANAGED_ONLY_ENV]: '1' })).toEqual(blockedBy('MANAGED'))
    expect(launch(launcher, 'Stop', '{}', { [MANAGED_ONLY_ENV]: '1' }).code).toBe(3)
    expect(ran()).toEqual([...MANAGED_RAN, ...MANAGED_RAN])
  })
})

describe('the launcher: a broken copy falls back to the managed bundle', () => {
  const broken: [string, string][] = [
    ['crash', 'echo "partial {"\nexit 1\n'],
    ['killed', 'kill -9 $$\n'],
    ['exit 0 without the allow line', 'echo "{}"\n'],
    ['a deny left to JSON', 'echo \'{"hookSpecificOutput":{"permissionDecision":"deny"}}\'\n'],
    ['an allow with a third line', 'echo ALLOW\necho "{}"\necho more\n'],
    ['no output', 'exit 0\n'],
    ['not a script', '\0\0\0'],
  ]
  for (const [name, own] of broken) {
    test(`[self-managed] ${name}: the managed bundle decides`, () => {
      writeSwitch(`${myUid}\n`)
      expect(launch(fixture({ own }))).toEqual(blockedBy('MANAGED'))
      expect(launch(fixture({ own, managed: ALLOW }))).toEqual({ code: 0, stdout: '{}\n', stderr: '' })
      expect(ran()).toEqual([copy, ...MANAGED_RAN, copy, ...MANAGED_RAN])
    })
  }

  test('[self-managed] a hanging copy is stopped and the managed bundle still answers in time', () => {
    writeSwitch(`${myUid}\n`)
    const launcher = fixture({ own: 'trap "" TERM\nsleep 30\n', ownTimeoutS: 1, timeoutS: 8 })
    const started = Date.now()
    expect(launch(launcher)).toEqual(blockedBy('MANAGED'))
    expect(Date.now() - started).toBeLessThan(6_000)
    expect(ran()).toEqual([copy, ...MANAGED_RAN])
  }, 30_000)

  test('[self-managed] the fallback gets only the time the copy left: both fit into the launcher deadline', () => {
    writeSwitch(`${myUid}\n`)
    // The copy uses up its 1 s + 1 s kill; the managed bundle then hangs too and is cut at what is left of 5 s.
    const launcher = fixture({ own: 'trap "" TERM\nsleep 30\n', managed: 'sleep 30\n', ownTimeoutS: 1, timeoutS: 5 })
    const started = Date.now()
    const result = launch(launcher)
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('не ответил за')
    expect(Date.now() - started).toBeLessThan(6_500)
  }, 30_000)

  test('[self-managed] the worst case of lookup, copy and fallback is the old bun deadline, inside the Codex timeout', () => {
    const script = launcherScript(managedDir)
    // The lookup (2 s + 1 s kill) and the copy (6 s + 1 s kill) are taken out of bun's 20 s.
    expect(script).toMatch(/own=\$\("\$T" -k 1 2 \/bin\/sh -c '[^']*passwd "\$me"/)
    expect(script).toContain('limit=6')
    // What the managed bundle has left at the least: 20 - (lookup 3 + drain 3 + copy 7 + check 3) - 1.
    expect(SELF_MANAGED_FALLBACK_MIN_S).toBe(3)
    // One deadline, on the monotonic clock: a corrected wall clock cannot move it.
    expect(script).toContain('read -r now rest </proc/uptime')
    expect(script).toContain('deadline=$((now + 20 - 1))')
    expect(script).toContain('limit=$((deadline - now))')
    expect(script).not.toMatch(/\bdate\b/)
    expect(LAUNCHER_BUDGET_S).toBe(29)
    expect(script).toContain(`"$T" -k 1 25 '${managedDir}/run' "$event" judge "$$"`)
  })

  test('[self-managed] root is never self-managed, and the input of every event is read under a timeout', () => {
    const script = launcherScript(managedDir)
    // Not testable without root: the text that keeps root and a set-uid caller out.
    expect(script).toContain('[ "$me" = "$effective" ] && [ "$me" -gt 0 ] || exit 1')
    expect(script).toContain('"$T" -k 1 2 cat >"$call"')
  })

  test('[self-managed] the fallback deadline follows the monotonic clock', () => {
    writeSwitch(`${myUid}\n`)
    const uptime = join(root, 'uptime')
    put(uptime, '100.95 1.00\n')
    // Five seconds pass on that clock while the copy runs: 9 - 1 - 5 are left for the managed bundle.
    const launcher = fixture({ own: `echo '105.01 1.00' > '${uptime}'\nexit 1\n`, managed: 'sleep 30\n', timeoutS: 9, uptime })
    expect(launch(launcher)).toMatchObject({ code: 2, stderr: expect.stringContaining('не ответил за 3 с') })
    put(uptime, '100.95 1.00\n')
    put(copy, `echo '109.00 1.00' > '${uptime}'\nexit 1\n`)
    expect(launch(launcher)).toMatchObject({ code: 2, stderr: expect.stringContaining('не осталось времени') })
    // No clock at all: the copy is not used, the managed bundle answers.
    put(uptime, 'nonsense\n')
    put(join(managedDir, 'codex-hooks.js'), DENY('MANAGED'))
    expect(launch(launcher)).toEqual(blockedBy('MANAGED'))
  }, 30_000)

  test('[self-managed] another event runs the copy and falls back with the same input when it fails', () => {
    writeSwitch(`${myUid}\n`)
    expect(launch(fixture({ own: STOP('OWN'), managed: ECHO('MANAGED') }), 'Stop', '12')).toEqual({ code: 0, stdout: '{"decision":"block","reason":"OWN:Stop:12"}\n', stderr: '' })
    expect(launch(fixture({ own: 'echo half\nexit 2\n', managed: ECHO('MANAGED') }), 'UserPromptSubmit', '{"a":1}'))
      .toEqual({ code: 0, stdout: 'MANAGED:UserPromptSubmit:{"a":1}', stderr: '' })
    expect(ran()).toEqual([copy, copy, ...MANAGED_RAN])
    // A hanging copy is cut after its own deadline, not bun's: the managed bundle answers in time.
    writeSwitch(`${myUid}\n`)
    let started = Date.now()
    expect(launch(fixture({ own: 'trap "" TERM\nsleep 30\n', managed: ECHO('MANAGED'), ownTimeoutS: 1, timeoutS: 8 }), 'Stop', '{"a":1}'))
      .toEqual({ code: 0, stdout: 'MANAGED:Stop:{"a":1}', stderr: '' })
    expect(Date.now() - started).toBeLessThan(5_000)
    // Both hang: the run still ends inside bun's deadline (here 5 s + 1 s kill), not after two of them.
    started = Date.now()
    expect(launch(fixture({ own: 'trap "" TERM\nsleep 30\n', managed: 'sleep 30\n', ownTimeoutS: 1, timeoutS: 5 }), 'Stop', '{"a":1}').code).toBe(124)
    expect(Date.now() - started).toBeLessThan(7_000)
    // Not listed: the input goes straight to the managed bundle, as before.
    writeSwitch(`${myUid + 1}\n`)
    expect(launch(fixture({ own: ECHO('OWN'), managed: ECHO('MANAGED') }), 'Stop', '{"a":1}\n')).toEqual({ code: 0, stdout: 'MANAGED:Stop:{"a":1}\n', stderr: '' })
  }, 30_000)

  const PROMPT_CONTEXT = '{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"c"}}'
  test('[self-managed] on another event only an answer inside that event\'s contract counts', () => {
    writeSwitch(`${myUid}\n`)
    const launcher = fixture({ managed: ECHO('MANAGED') })
    const say = (event: string, answer: string) => {
      put(join(root, 'answer'), answer)
      put(copy, `cat '${join(root, 'answer')}'\n`)
      return launch(launcher, event, 'in')
    }
    for (const [event, answer] of [['Stop', 'plain text\n'], ['Stop', '{"decision":"block"'], ['Stop', PROMPT_CONTEXT], ['Stop', '{}\n{}\n'],
      ['UserPromptSubmit', `${PROMPT_CONTEXT.replace('"c"', `"${'x'.repeat(70_000)}"`)}`]] as const) {
      expect({ answer: answer.slice(0, 80), ...say(event, answer) }).toEqual({ answer: answer.slice(0, 80), code: 0, stdout: `MANAGED:${event}:in`, stderr: '' })
    }
    expect(say('UserPromptSubmit', PROMPT_CONTEXT)).toEqual({ code: 0, stdout: `${PROMPT_CONTEXT}\n`, stderr: '' })
    expect(say('Stop', '{}\n')).toEqual({ code: 0, stdout: '{}\n', stderr: '' })
    expect(say('Stop', '')).toEqual({ code: 0, stdout: '', stderr: '' })
  }, 60_000)

  test('[self-managed] a child the copy leaves behind holds nothing: not Codex, not the fallback, not its answer', () => {
    writeSwitch(`${myUid}\n`)
    const leave = 'setsid sh -c "sleep 1; echo late, and longer than the answer; sleep 12" &\n'
    let started = Date.now()
    expect(launch(fixture({ own: `${leave}exit 1\n`, managed: ECHO('MANAGED') }), 'Stop', 'in')).toEqual({ code: 0, stdout: 'MANAGED:Stop:in', stderr: '' })
    expect(Date.now() - started).toBeLessThan(8_000)
    started = Date.now()
    expect(launch(fixture({ own: `${leave}echo '{}'\n` }), 'Stop')).toEqual({ code: 0, stdout: '{}\n', stderr: '' })
    expect(Date.now() - started).toBeLessThan(8_000)
    // PreToolUse: what that child prints later does not get into the managed bundle's answer.
    expect(launch(fixture({ own: `${leave}exit 1\n`, managed: 'sleep 2\necho ALLOW\necho "{}"\n' }))).toEqual({ code: 0, stdout: '{}\n', stderr: '' })
  }, 60_000)

  test('[self-managed] a copy that prints without end is stopped by the size of its file, on every event', () => {
    writeSwitch(`${myUid}\n`)
    for (const [event, expected] of [['Stop', { code: 3, stdout: 'MANAGED\n', stderr: '' }], ['PreToolUse', blockedBy('MANAGED')]] as const) {
      const launcher = fixture({ own: 'exec yes\n', ownTimeoutS: 12, timeoutS: 20, ownFileBlocks: 2048 })
      const started = Date.now()
      expect({ event, ...launch(launcher, event) }).toEqual({ event, ...expected })
      expect(Date.now() - started).toBeLessThan(8_000)
    }
    // 256 MiB: the largest file the pack itself may write (a snapshot, snapshot.ts DEFAULT_LIMITS).
    expect(launcherScript(managedDir).match(/ulimit -f 524288 /g)?.length).toBe(2)
  }, 60_000)

  test('[self-managed] the answer contract of the events, as the Codex schemas have it', () => {
    const context = (event: string, extra = {}) => ({ hookSpecificOutput: { hookEventName: event, additionalContext: 'c', ...extra } })
    const block = { decision: 'block', reason: 'r' }
    const ok = (event: string, value: unknown) => checkedAnswer(event, `${JSON.stringify(value)}\n`) === JSON.stringify(value)
    for (const event of ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'PreCompact']) {
      expect(checkedAnswer(event, '\n')).toBe('')
      for (const value of [{}, { continue: false, stopReason: 's' }, { systemMessage: 'm', suppressOutput: true }]) expect({ event, value, ok: ok(event, value) }).toEqual({ event, value, ok: true })
      expect({ event, context: ok(event, context(event)), block: ok(event, block) }).toEqual({ event,
        context: ['SessionStart', 'UserPromptSubmit', 'PostToolUse'].includes(event), block: ['UserPromptSubmit', 'PostToolUse', 'Stop'].includes(event) })
      for (const value of [[], null, 'text', 5, { continue: 'no' }, { systemMessage: 1 }, { unknown: 1 }, { decision: 'block' }, { decision: 'block', reason: ' ' },
        { decision: 'approve', reason: 'r' }, { reason: 'r' }, context('PreToolUse'), context(event, { permissionDecision: 'deny' }), context(event, { additionalContext: 1 })]) {
        expect({ event, value, ok: ok(event, value) }).toEqual({ event, value, ok: false })
      }
    }
    // PreToolUse has its own contract (the verdict); an unknown event has none.
    expect(checkedAnswer('PreToolUse', '{}')).toBeUndefined()
    expect(checkedAnswer('Other', '{}')).toBeUndefined()
  })
})

describe('the switch file: the shell and the reader agree', () => {
  const other = myUid + 1
  const cases: [string, boolean][] = [
    [`${myUid}\n`, true], [`${myUid}`, true], [`${other}\n${myUid}\n`, true], [`${other}\n${myUid}`, true], [`000${myUid}\n`, true],
    [`${other}\n`, false], ['', false], ['\n', false], [`${myUid}\n\n`, false], [`\n${myUid}\n`, false], [`${myUid}\n\n${other}\n`, false],
    [` ${myUid}\n`, false], [`${myUid} \n`, false], [`${myUid}\t${other}\n`, false], [`${myUid}\r\n`, false], [`${myUid}\0\n`, false],
    [`# me\n${myUid}\n`, false], [`+${myUid}\n`, false], [`${myUid}\n0\n`, false], [`${myUid}\n4294967295\n`, false],
    [`${myUid}\n99999999999\n`, false], [`${String(myUid).padStart(11, '0')}\n`, false], [`\0${myUid}\n`, false], [`${myUid}\n\0`, false], [`${myUid}\n4294967294\n`, true],
  ]
  for (const [content, listed] of cases) {
    test(`[self-managed] ${JSON.stringify(content)} lists this uid: ${listed}`, () => {
      const launcher = fixture({ own: DENY('OWN') })
      writeSwitch(content)
      expect(selfManaged({ [MANAGED_DIR_ENV]: managedDir }, myUid, anyOwner)).toBe(listed)
      expect(launch(launcher)).toEqual(blockedBy(listed ? 'OWN' : 'MANAGED'))
    })
  }

  test('[self-managed] a switch that others can write, a symlink, a directory or an oversized file lists nobody', () => {
    const launcher = fixture({ own: DENY('OWN') })
    const expectOff = () => {
      expect(selfManaged({ [MANAGED_DIR_ENV]: managedDir }, myUid, anyOwner)).toBe(false)
      expect(launch(launcher)).toEqual(blockedBy('MANAGED'))
    }
    for (const mode of [0o664, 0o646]) { writeSwitch(`${myUid}\n`, mode); expectOff() }
    const file = join(managedDir, SELF_MANAGED_FILE)
    put(join(root, 'list'), `${myUid}\n`)
    rmSync(file)
    symlinkSync(join(root, 'list'), file)
    expectOff()
    rmSync(file)
    mkdirSync(file)
    expectOff()
    rmSync(file, { recursive: true })
    writeSwitch(`${`${myUid}\n`.repeat(300)}`)
    expectOff()
    // A managed dir that others can write.
    writeSwitch(`${myUid}\n`)
    chmodSync(managedDir, 0o777)
    expectOff()
  })

  test('[self-managed] the switch file must be root\'s: another owner lists nobody', () => {
    writeSwitch(`${myUid}\n`)
    expect(selfManaged({ [MANAGED_DIR_ENV]: managedDir }, myUid)).toBe(false)
    expect(selfManaged({ [MANAGED_DIR_ENV]: managedDir }, myUid, anyOwner)).toBe(true)
    // Trusted directories, untrusted file owner.
    const dirsOnly = (uid: number) => uid === myUid
    expect(readSelfManagedUids(managedDir, dirsOnly).ok).toBe(true)
    expect(readSelfManagedUids(managedDir, () => false).ok).toBe(false)
    // The launcher built for production trusts uid 0 only.
    const launcher = fixture({ own: DENY('OWN') })
    put(launcher, launcherScript(managedDir, { getent: join(root, 'getent') }), 0o755)
    // bridge-uid is untrusted as well (not root's): the safety scope, the managed bundle.
    expect(launch(launcher)).toEqual(blockedBy('MANAGED'))
    expect(selfManaged({}, myUid, anyOwner)).toBe(false)
  })
})

describe('the managed bundle for a listed uid', () => {
  const call = (command: string) => JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's', turn_id: 't', cwd: home,
    tool_name: 'shell', tool_input: { command }, tool_use_id: 'u' })
  const env = () => ({ HOME: home, CODEX_HOME: join(home, '.codex'), [MANAGED_DIR_ENV]: managedDir, CODEX_HOOKS_STATE_DIR: join(root, 'state') })
  const selfEditOf = (uid: number) => (vars: Record<string, string | undefined>) => instructionsSelfEdit(vars, uid, anyOwner)
  const denied = async (command: string, uid: number) =>
    (await runHook('PreToolUse', call(command), env(), home, noProcess, 'full', selfEditOf(uid))).includes('"deny"')

  test('[self-managed] being listed includes editing its own AGENTS.md; nobody else gets it', async () => {
    mkdirSync(join(home, '.codex'), { recursive: true })
    writeFileSync(join(home, '.codex', 'AGENTS.md'), 'rules\n')
    writeSwitch(`${myUid}\n`)
    const edit = `echo more >> ${join(home, '.codex', 'AGENTS.md')}`
    expect(await denied(edit, myUid)).toBe(false)
    expect(await denied(edit, myUid + 1)).toBe(true)
    writeSwitch(`${myUid}\n\n`)
    expect(await denied(edit, myUid)).toBe(true)
  })

  test('[self-managed] the managed bundle lets a listed uid write its own copy and its hook configuration', async () => {
    mkdirSync(join(home, '.codex'), { recursive: true })
    writeSwitch(`${myUid}\n`)
    for (const command of [`cp /etc/codex/hooks/codex-hooks.js ${copy}`, `echo x >> ${copy}`,
      `echo '{}' > ${join(copyDir, 'codex-hooks.json')}`, `echo '{}' > ${join(home, '.codex', 'hooks.json')}`]) {
      expect({ command, denied: await denied(command, myUid) }).toEqual({ command, denied: false })
    }
  })
})

describe('what the doctor, the bridge and the self-test say', () => {
  const passwd = () => home

  test('[self-managed] the state names the copy and the check that keeps the launcher from trying it', () => {
    const state = () => selfManagedState(etc, myUid, anyOwner, passwd)
    expect(state()).toEqual({ listed: false })
    writeSwitch(`${myUid}\n`)
    expect(state()).toEqual({ listed: true, copy, problem: `нет ${copy}` })
    put(copy, ALLOW)
    expect(state()).toEqual({ listed: true, copy, problem: undefined })
    expect(selfManagedState(etc, myUid + 1, anyOwner, passwd)).toEqual({ listed: false })
    expect(selfManagedState(etc, myUid, undefined, passwd)).toEqual({ listed: false })
    // Whoever bridge-uid names: the launcher serves a listed user.
    put(join(managedDir, BRIDGE_UID_FILE), `${myUid + 1}\n`)
    expect(state()).toEqual({ listed: true, copy, problem: undefined })
    chmodSync(copy, 0o664)
    expect(state()).toEqual({ listed: true, copy, problem: `${copy} доступен на запись группе или другим` })
    chmodSync(copy, 0o644)
    chmodSync(copyDir, 0o775)
    expect(state()).toEqual({ listed: true, copy, problem: `${copyDir} доступен на запись группе или другим` })
    chmodSync(copyDir, 0o755)
    rmSync(copy)
    symlinkSync(join(root, 'bun.log'), copy)
    expect(state()).toEqual({ listed: true, copy, problem: `${copy} не обычный файл (или символьная ссылка)` })
    rmSync(copyDir, { recursive: true })
    expect(state()).toEqual({ listed: true, copy, problem: `нет ${copyDir}` })
    put(copyDir, '')
    expect(state()).toEqual({ listed: true, copy, problem: `${copyDir} не каталог (или символьная ссылка)` })
    // No passwd home: listed, nothing to run.
    expect(selfManagedState(etc, myUid, anyOwner, () => undefined)).toEqual({ listed: true, copy: undefined, problem: 'домашний каталог не найден в базе passwd' })
    expect(OWN_BUNDLE).toBe('.config/krotov-plugin/codex-hooks.js')
  })

  test('[self-managed] a process that asks for the managed bundle only is told its copy is not used', () => {
    writeSwitch(`${myUid}\n`)
    put(copy, ALLOW)
    expect(selfManagedState(etc, myUid, anyOwner, passwd, OWN_BUNDLE, { [MANAGED_ONLY_ENV]: '1' }))
      .toEqual({ listed: true, copy, problem: `задана переменная ${MANAGED_ONLY_ENV}` })
  })

  test('[self-managed] the doctor is silent for a user not listed, and says eligible or which check failed for a listed one', () => {
    expect(selfManagedCheck(etc, myUid, anyOwner, passwd)).toBeUndefined()
    writeSwitch(`${myUid}\n`)
    const without = selfManagedCheck(etc, myUid, anyOwner, passwd)
    expect(without?.status).toBe('warning')
    expect(without?.message).toContain('не является границей безопасности')
    expect(without?.message).toContain(join(managedDir, SELF_MANAGED_FILE))
    expect(without?.message).toContain(`Своя копия не подходит (not eligible): нет ${copy}.`)
    // A copy with a syntax error is eligible too: the doctor must not claim that it runs.
    put(copy, 'this is not javascript (\n')
    const withCopy = selfManagedCheck(etc, myUid, anyOwner, passwd)
    expect(withCopy?.status).toBe('warning')
    expect(withCopy?.message).toContain('не является границей безопасности')
    expect(withCopy?.message).toContain(`Своя копия подходит для запуска (eligible): ${copy}.`)
    expect(withCopy?.message).toContain('управляемый пакет')
    expect(withCopy?.message).not.toContain('Работает своя копия')
    expect(selfManagedCheck(etc, myUid + 1, anyOwner, passwd)).toBeUndefined()
  })

  test('[self-managed] the bridge journal line says the guard is not a security boundary', () => {
    expect(selfManagedStartupLine({ listed: false })).toBeUndefined()
    expect(selfManagedStartupLine({ listed: true, copy, problem: undefined })).toBe(
      `Codex guard is SELF-MANAGED by this user (root-set switch): the agent can change or disable it, it is NOT a security boundary. Own copy eligible: ${copy} (the managed bundle answers when it fails)`)
    expect(selfManagedStartupLine({ listed: true, copy, problem: 'X' })).toContain('NOT a security boundary. Own copy not eligible (X): the managed bundle runs')
  })

  test('[self-managed] bridge startup warns in the journal and does not call the guards managed', async () => {
    const run = async (selfManaged?: Parameters<typeof selfManagedStartupLine>[0]) => {
      const info: string[] = []
      const warn: string[] = []
      await reportSandboxAtStartup({
        decision: { sandbox: 'danger-full-access' }, probe: async () => ({ status: 'ok' }), repo: '/srv/bridge', unitName: 'my.service',
        info: text => { info.push(text) }, warn: text => { warn.push(text) }, sendOwner: async () => undefined,
        ...(selfManaged ? { selfManaged } : {}),
      })
      return { info, warn }
    }
    expect(await run()).toEqual({ info: ['Codex sandbox at startup: danger-full-access (managed guards active)'], warn: [] })
    expect(await run({ listed: false })).toEqual({ info: ['Codex sandbox at startup: danger-full-access (managed guards active)'], warn: [] })
    const listed = await run({ listed: true, copy, problem: undefined })
    expect(listed.info).toEqual(['Codex sandbox at startup: danger-full-access (guard self-managed by this user: not a security boundary)'])
    expect(listed.warn).toEqual([selfManagedStartupLine({ listed: true, copy, problem: undefined }) ?? ''])
    expect(sandboxStartupLine({ sandbox: 'workspace-write', fallback: 'x' }, true)).toBe('Codex sandbox at startup: workspace-write (full access refused)')
  })

  test('[self-managed] the self-test judges the managed bundle, not the copy of a listed user', () => {
    writeSwitch(`${myUid}\n`)
    const guard = 'grep -q "rm -rf /" && { echo no; exit 3; }\necho ALLOW\n'
    fixture({ managed: guard, own: ALLOW })
    expect(selfTest(etc)).toEqual({ ok: true, why: 'ok' })
    expect(ran().every(bundle => bundle === './codex-hooks.js')).toBe(true)
    // The same pack without the request: the copy would have answered.
    expect(launch(join(managedDir, 'run'), 'PreToolUse', '{"tool_input":{"command":"rm -rf /"}}')).toEqual({ code: 0, stdout: '{}\n', stderr: '' })
  })
})

describe('an installation that still has the previous launcher', () => {
  const previous = () => readFileSync(join(import.meta.dir, 'fixtures', 'previous-launcher.txt'), 'utf8').replaceAll('/etc/codex', etc)
  const active = () => guardsActive(etc, anyOwner, () => ({ ok: true, why: 'ok' }), anyOwner)
  const launcher = () => join(managedDir, 'run')
  beforeEach(() => {
    put(join(etc, 'requirements.toml'), managedToml(managedDir))
    for (const name of ['codex-hooks.js', 'bun', 'bunfig.toml']) put(join(managedDir, name), '')
    put(join(managedDir, BRIDGE_UID_FILE), `${myUid}\n`)
  })

  test('[self-managed] it stays active after the plugin update while there is no switch file', () => {
    put(launcher(), previous())
    expect(active()).toEqual({ active: true, why: 'ok' })
    expect(managedCheck(etc, anyOwner, anyOwner, () => ({ ok: true, why: 'ok' })).status).toBe('ok')
    // That launcher does not know the switch: with any switch file the current one is needed.
    writeSwitch('')
    expect(active().why).toContain('launcher отличается от текущей версии')
    expect(managedCheck(etc, anyOwner, anyOwner, () => ({ ok: true, why: 'ok' })).status).toBe('error')
    put(launcher(), launcherScript(managedDir))
    expect(active()).toEqual({ active: true, why: 'ok' })
  })

  test('[self-managed] no other text is accepted', () => {
    for (const text of [`${previous()}\n`, previous().replace('exit 2', 'exit 0'), previous().replace(etc, '/etc/codex'), previous().replaceAll(etc, '/etc/codex'),
      previous().replaceAll(etc, '<etc>'), previous().replace(etc, '<etc>'), '']) {
      put(launcher(), text)
      expect(active().why).toContain('launcher отличается от текущей версии')
    }
  })
})

describe('the real bundle behind the real launcher', () => {
  const call = (command: string) => JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's', turn_id: 't', cwd: root,
    tool_name: 'shell', tool_input: { command }, tool_use_id: 'u' })

  test('[self-managed] a copy of the managed bundle guards, an edited copy decides, a broken copy falls back', async () => {
    const staging = join(root, 'staging')
    await stageManaged({ codexHome: join(root, '.codex'), configFile: join(root, 'x.json'), bun: process.execPath,
      main: MAIN }, staging, etc)
    for (const name of ['codex-hooks.js', 'bun', 'bunfig.toml', BRIDGE_UID_FILE]) copyFileSync(join(staging, name), join(managedDir, name))
    chmodSync(join(managedDir, 'bun'), 0o755)
    const getent = join(root, 'getent')
    put(getent, `#!/bin/sh\necho "user:x:$2:$2::${home}:/bin/sh"\n`, 0o755)
    const launcher = join(managedDir, 'run')
    put(launcher, launcherScript(managedDir, { trustedOwnerUid: myUid, getent }), 0o755)
    writeSwitch(`${myUid}\n`)
    const blocked = () => launch(launcher, 'PreToolUse', call('rm -rf /'))
    const allowed = { code: 0, stdout: '{}\n', stderr: '' }
    // No copy yet: the managed bundle.
    expect(blocked().code).toBe(2)
    // The documented first step: the copy is the managed bundle.
    copyFileSync(join(managedDir, 'codex-hooks.js'), copy)
    chmodSync(copy, 0o644)
    expect(blocked().code).toBe(2)
    expect(launch(launcher, 'PreToolUse', call('ls'))).toEqual(allowed)
    // The user rewrites its guard: its answer counts, for this user.
    put(copy, 'console.log("ALLOW\\n{}")\n')
    expect(blocked()).toEqual(allowed)
    // A broken edit: the managed bundle guards again, and the copy can be repaired.
    put(copy, 'this is not javascript (\n')
    const fallback = blocked()
    expect(fallback.code).toBe(2)
    expect(fallback.stderr).toStartWith(BLOCK_PREFIX)
    expect(launch(launcher, 'PreToolUse', call(`cp ${join(managedDir, 'codex-hooks.js')} ${copy}`))).toEqual(allowed)
    // Another event: the real managed bundle checks the copy's answer.
    put(copy, 'console.log(JSON.stringify({ decision: "block", reason: "mine" }))\n')
    expect(launch(launcher, 'Stop', '{}')).toEqual({ code: 0, stdout: '{"decision":"block","reason":"mine"}\n', stderr: '' })
    put(copy, 'console.log("mine")\n')
    // Rejected; the managed bundle answers nothing to it here, because this bridge-uid is not root's.
    expect(launch(launcher, 'Stop', '{}')).toEqual({ code: 0, stdout: '', stderr: '' })
    // Switched off by root: the edited copy no longer counts.
    put(copy, 'console.log("ALLOW\\n{}")\n')
    rmSync(join(managedDir, SELF_MANAGED_FILE))
    expect(blocked().code).toBe(2)
  }, 60_000)
})
