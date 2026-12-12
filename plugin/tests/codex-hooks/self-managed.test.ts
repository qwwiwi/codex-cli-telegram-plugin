// The root-set switch <managedDir>/self-managed: a uid listed there owns its guard. The managed
// launcher then runs that user's own copy of the bundle (<passwd home>/.config/krotov-plugin/
// codex-hooks.js) when it is a regular file of that uid that nobody else can write, and falls back
// to the managed bundle when the copy is missing, untrusted, crashes, hangs or answers nonsense.
// Missing, malformed or untrusted switch = not listed; for everyone not listed nothing changes.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runHook } from '../../../codex-hooks/src/entry.js'
import { BLOCK_PREFIX, LAUNCHER_BUDGET_S, launcherScript, stageManaged, MANAGED_ONLY_ENV, OWN_BUNDLE, SELF_MANAGED_FALLBACK_MIN_S, selfManagedCheck, selfManagedState, selfTest } from '../../../codex-hooks/src/install.js'
import { BRIDGE_UID_FILE, instructionsSelfEdit, MANAGED_DIR_ENV, readSelfManagedUids, SELF_MANAGED_FILE, selfManaged } from '../../../codex-hooks/src/scope.js'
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

// The fake bun runs the "bundle" as a shell script and records which bundle it was given.
const fakeBun = () => `#!/bin/sh\nshift 2\nprintf '%s\\n' "$1" >> '${log}'\nexec /bin/sh "$@"\n`
const DENY = (who: string) => `echo ${who}\nexit 3\n`
const ALLOW = 'echo ALLOW\necho "{}"\n'
const ECHO = (who: string) => `printf '${who}:%s:' "$1"\ncat\n`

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

interface Fixture { bridgeUid?: number; managed?: string; own?: string; timeoutS?: number; ownTimeoutS?: number; passwdHome?: string; ownRel?: string }

// A managed dir whose launcher trusts the test runner as root, with a fake bun and a fake passwd
// lookup that names `home` as the home of every uid.
function fixture({ bridgeUid = myUid, managed = DENY('MANAGED'), own, timeoutS, ownTimeoutS, passwdHome = home, ownRel }: Fixture = {}): string {
  put(join(managedDir, BRIDGE_UID_FILE), `${bridgeUid}\n`)
  put(join(managedDir, 'bun'), fakeBun(), 0o755)
  put(join(managedDir, 'codex-hooks.js'), managed)
  if (own !== undefined) put(copy, own)
  const getent = join(root, 'getent')
  put(getent, `#!/bin/sh\necho "user:x:$2:$2::${passwdHome}:/bin/sh"\n`, 0o755)
  const launcher = join(managedDir, 'run')
  put(launcher, launcherScript(managedDir, { trustedOwnerUid: myUid, getent, ...(timeoutS ? { timeoutS } : {}),
    ...(ownTimeoutS ? { ownTimeoutS } : {}), ...(ownRel ? { ownRel } : {}) }), 0o755)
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
        expect({ dir, mode, ...selfManagedState(etc, myUid, anyOwner, () => home) }).toEqual({ dir, mode, listed: true, copy, inUse: false })
      }
      chmodSync(dir, 0o755)
    }
    expect(selfManagedState(etc, myUid, anyOwner, () => home)).toEqual({ listed: true, copy, inUse: true })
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
    expect(selfManagedState(etc, myUid, anyOwner, () => '/usr', 'bin/env')).toEqual({ listed: true, copy: '/usr/bin/env', inUse: false })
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

  test('[self-managed] a user a trusted bridge-uid proves is not the bridge stays a no-op, listed or not', () => {
    writeSwitch(`${myUid}\n`)
    expect(launch(fixture({ bridgeUid: myUid + 1, own: DENY('OWN') }))).toEqual({ code: 0, stdout: '', stderr: '' })
    expect(ran()).toEqual([])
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
    // What the managed bundle has left at the least: 20 - (lookup 3 + drain 3 + copy 7) - 1.
    expect(SELF_MANAGED_FALLBACK_MIN_S).toBe(6)
    expect(script).toContain('limit=$((20 - (now - started) - 1))')
    expect(LAUNCHER_BUDGET_S).toBe(29)
    expect(script).toContain(`"$T" -k 1 25 '${managedDir}/run' PreToolUse judge "$$"`)
  })

  test('[self-managed] another event runs the copy and falls back with the same input when it fails', () => {
    writeSwitch(`${myUid}\n`)
    expect(launch(fixture({ own: ECHO('OWN'), managed: ECHO('MANAGED') }), 'Stop', '{"a":1}')).toEqual({ code: 0, stdout: 'OWN:Stop:{"a":1}\n', stderr: '' })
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
})

describe('the switch file: the shell and the reader agree', () => {
  const other = myUid + 1
  const cases: [string, boolean][] = [
    [`${myUid}\n`, true], [`${myUid}`, true], [`${other}\n${myUid}\n`, true], [`${other}\n${myUid}`, true], [`000${myUid}\n`, true],
    [`${other}\n`, false], ['', false], ['\n', false], [`${myUid}\n\n`, false], [`\n${myUid}\n`, false], [`${myUid}\n\n${other}\n`, false],
    [` ${myUid}\n`, false], [`${myUid} \n`, false], [`${myUid}\t${other}\n`, false], [`${myUid}\r\n`, false], [`${myUid}\0\n`, false],
    [`# me\n${myUid}\n`, false], [`+${myUid}\n`, false], [`${myUid}\n0\n`, false], [`${myUid}\n4294967295\n`, false],
    [`${myUid}\n99999999999\n`, false], [`${myUid}\n4294967294\n`, true],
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

  test('[self-managed] the state names the copy and whether the launcher would run it', () => {
    expect(selfManagedState(etc, myUid, anyOwner, passwd)).toEqual({ listed: false })
    writeSwitch(`${myUid}\n`)
    expect(selfManagedState(etc, myUid, anyOwner, passwd)).toEqual({ listed: true, copy, inUse: false })
    put(copy, ALLOW)
    expect(selfManagedState(etc, myUid, anyOwner, passwd)).toEqual({ listed: true, copy, inUse: true })
    expect(selfManagedState(etc, myUid + 1, anyOwner, passwd)).toEqual({ listed: false })
    expect(selfManagedState(etc, myUid, undefined, passwd)).toEqual({ listed: false })
    // A user a trusted bridge-uid proves is not the bridge: the launcher runs nothing for it, listed or not.
    put(join(managedDir, BRIDGE_UID_FILE), `${myUid + 1}\n`)
    expect(selfManagedState(etc, myUid, anyOwner, passwd)).toEqual({ listed: false })
    expect(selfManagedCheck(etc, myUid, anyOwner, passwd)).toBeUndefined()
    put(join(managedDir, BRIDGE_UID_FILE), `${myUid}\n`)
    expect(selfManagedState(etc, myUid, anyOwner, passwd)).toEqual({ listed: true, copy, inUse: true })
    chmodSync(copy, 0o664)
    expect(selfManagedState(etc, myUid, anyOwner, passwd)).toEqual({ listed: true, copy, inUse: false })
    chmodSync(copy, 0o644)
    chmodSync(copyDir, 0o775)
    expect(selfManagedState(etc, myUid, anyOwner, passwd)).toEqual({ listed: true, copy, inUse: false })
    chmodSync(copyDir, 0o755)
    rmSync(copy)
    symlinkSync(join(root, 'bun.log'), copy)
    expect(selfManagedState(etc, myUid, anyOwner, passwd)).toEqual({ listed: true, copy, inUse: false })
    // No passwd home: listed, nothing to run.
    expect(selfManagedState(etc, myUid, anyOwner, () => undefined)).toEqual({ listed: true, copy: undefined, inUse: false })
    expect(OWN_BUNDLE).toBe('.config/krotov-plugin/codex-hooks.js')
  })

  test('[self-managed] the doctor is silent for a user not listed and plain for a listed one', () => {
    expect(selfManagedCheck(etc, myUid, anyOwner, passwd)).toBeUndefined()
    writeSwitch(`${myUid}\n`)
    const without = selfManagedCheck(etc, myUid, anyOwner, passwd)
    expect(without?.status).toBe('warning')
    expect(without?.message).toContain('не является границей безопасности')
    expect(without?.message).toContain(join(managedDir, SELF_MANAGED_FILE))
    expect(without?.message).toContain('своей копии нет')
    put(copy, ALLOW)
    const withCopy = selfManagedCheck(etc, myUid, anyOwner, passwd)
    expect(withCopy?.status).toBe('warning')
    expect(withCopy?.message).toContain('не является границей безопасности')
    expect(withCopy?.message).toContain(copy)
    expect(selfManagedCheck(etc, myUid + 1, anyOwner, passwd)).toBeUndefined()
  })

  test('[self-managed] the bridge journal line says the guard is not a security boundary', () => {
    expect(selfManagedStartupLine({ listed: false })).toBeUndefined()
    expect(selfManagedStartupLine({ listed: true, copy, inUse: true })).toBe(
      `Codex guard is SELF-MANAGED by this user (root-set switch): the agent can change or disable it, it is NOT a security boundary. Own copy in use: ${copy}`)
    expect(selfManagedStartupLine({ listed: true, copy, inUse: false })).toContain('NOT a security boundary. No usable own copy: the managed bundle runs')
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
    const listed = await run({ listed: true, copy, inUse: true })
    expect(listed.info).toEqual(['Codex sandbox at startup: danger-full-access (guard self-managed by this user: not a security boundary)'])
    expect(listed.warn).toEqual([selfManagedStartupLine({ listed: true, copy, inUse: true }) ?? ''])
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

describe('the real bundle behind the real launcher', () => {
  const call = (command: string) => JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's', turn_id: 't', cwd: root,
    tool_name: 'shell', tool_input: { command }, tool_use_id: 'u' })

  test('[self-managed] a copy of the managed bundle guards, an edited copy decides, a broken copy falls back', async () => {
    const staging = join(root, 'staging')
    await stageManaged({ codexHome: join(root, '.codex'), configFile: join(root, 'x.json'), bun: process.execPath,
      main: join(import.meta.dir, '..', '..', '..', 'codex-hooks', 'src', 'main.ts') }, staging, etc)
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
    // Switched off by root: the edited copy no longer counts.
    put(copy, 'console.log("ALLOW\\n{}")\n')
    rmSync(join(managedDir, SELF_MANAGED_FILE))
    expect(blocked().code).toBe(2)
  }, 60_000)
})
