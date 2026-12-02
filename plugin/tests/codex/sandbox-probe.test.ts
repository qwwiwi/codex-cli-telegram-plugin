// Issue #36: the owner must learn that the agent lost full access or that its sandbox runs nothing.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { reportSandboxAtStartup, sandboxStartupLine } from '../../src/codex/full-access.js'
import { CodexRpcError } from '../../src/codex/rpc.js'
import { bwrapFile, bwrapProfileCommand, classifySandboxProbe, findBundledBwrap, probeSandbox, sandboxFix, type SandboxHost, type SandboxProbe } from '../../src/codex/sandbox-probe.js'
import { finalCheck } from '../../scripts/setup-final-check.js'
import { runDoctor } from '../../scripts/doctor.js'

const dirs: string[] = []
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'krot-sandbox-probe-')); dirs.push(dir); return dir }
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const UID_MAP = 'bwrap: setting up uid map: Permission denied'
const userns: SandboxProbe = { status: 'userns', detail: UID_MAP }
const LAUNCHER = '/etc/codex/hooks/run: launcher отличается от текущей версии'
const DEAD = 'песочница не может выполнять команды'

describe('sandbox probe classification', () => {
  test('[#36] a failed user namespace is told apart from other failures and from no answer', () => {
    expect(classifySandboxProbe({ exitCode: 0, stdout: '', stderr: '' })).toEqual({ status: 'ok' })
    expect(classifySandboxProbe({ exitCode: 1, stderr: UID_MAP + '\n' })).toEqual(userns)
    expect(classifySandboxProbe({ exitCode: 1, stderr: 'bwrap: No permissions to create new namespace, likely because' }).status).toBe('userns')
    expect(classifySandboxProbe({ exitCode: 1, stderr: 'bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted' }).status).toBe('userns')
    expect(classifySandboxProbe({ exitCode: 127, stderr: 'no such file' })).toEqual({ status: 'failed', detail: 'no such file' })
    expect(classifySandboxProbe({}).status).toBe('unknown')
  })

  test('[#36] an RPC refusal is a sandbox failure only when it names the bwrap error', () => {
    const refused = (text: string) => new CodexRpcError('rejected', 'Codex rejected the request', -32603, text)
    expect(classifySandboxProbe(refused('exec failed: ' + UID_MAP)).status).toBe('userns')
    // A Codex without the method proves nothing about its sandbox.
    expect(classifySandboxProbe(refused('method not found')).status).toBe('unknown')
    expect(classifySandboxProbe(new CodexRpcError('timeout', 'no answer')).status).toBe('unknown')
  })

  test('[#36] the probe asks the App Server to run one command in the sandbox of owner turns', async () => {
    const dir = temp()
    const log = join(dir, 'requests')
    const server = join(dir, 'server.ts')
    writeFileSync(server, `import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) continue
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ method, params }) + '\\n')
  const result = method === 'command/exec' ? { exitCode: 1, stdout: '', stderr: ${JSON.stringify(UID_MAP)} } : {}
  process.stdout.write(JSON.stringify({ id, result }) + '\\n')
}
`)
    expect(await probeSandbox(process.env, dir, { command: [process.execPath, server] })).toEqual(userns)
    const requests = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { method: string; params: unknown })
    expect(requests.find(request => request.method === 'command/exec')?.params).toMatchObject({
      command: ['/bin/sh', '-c', 'exit 0'], cwd: dir, sandboxPolicy: { type: 'workspaceWrite', writableRoots: [dir], networkAccess: true },
    })
  })
})

test('[#36] a probe whose App Server cannot even be started is unknown, not an exception', async () => {
  // A NUL byte makes spawn itself throw, before any RPC exists.
  expect((await probeSandbox(process.env, temp(), { command: ['codex\0'] })).status).toBe('unknown')
})

describe('startup report', () => {
  const run = async (decision: Parameters<typeof sandboxStartupLine>[0], probe: SandboxProbe) => {
    const sent: string[] = []
    const info: string[] = []
    const warn: string[] = []
    await reportSandboxAtStartup({
      decision, probe: async () => probe, fix: () => 'sudo FIX', repo: '/srv/my bridge', unitName: 'my.service',
      info: text => { info.push(text) }, warn: text => { warn.push(text) }, sendOwner: async text => { sent.push(text) },
    })
    return { sent, info, warn }
  }

  test('[#36] every start logs the effective sandbox', async () => {
    expect((await run({ sandbox: 'danger-full-access' }, { status: 'ok' })).info)
      .toEqual(['Codex sandbox at startup: danger-full-access (managed guards active)'])
    expect((await run({ sandbox: undefined }, { status: 'ok' })).info).toEqual(['Codex sandbox at startup: workspace-write'])
    expect((await run({ sandbox: 'workspace-write', fallback: 'x' }, { status: 'ok' })).info)
      .toEqual(['Codex sandbox at startup: workspace-write (full access refused)'])
  })

  test('[#36] a refused full access sends the owner one message with the reason and the fix commands', async () => {
    const { sent, warn } = await run({ sandbox: 'workspace-write', fallback: LAUNCHER }, { status: 'ok' })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain(LAUNCHER)
    expect(sent[0]).toContain("cd '/srv/my bridge' && ./install.sh --hooks")
    expect(sent[0]).toContain('systemctl --user restart my.service')
    expect(sent[0]).not.toContain('sudo FIX')
    expect(warn[0]).toContain('Full access refused at startup')
  })

  test('[#36] a refused full access and a dead sandbox are one message', async () => {
    const { sent } = await run({ sandbox: 'workspace-write', fallback: LAUNCHER }, userns)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain(LAUNCHER)
    expect(sent[0]).toContain(DEAD)
    expect(sent[0]).toContain('sudo FIX')
  })

  test('[#36] a dead sandbox alone is reported; a working or unused one is not', async () => {
    expect((await run({ sandbox: undefined }, userns)).sent).toHaveLength(1)
    expect((await run({ sandbox: undefined }, { status: 'ok' })).sent).toEqual([])
    const full = await run({ sandbox: 'danger-full-access' }, userns)
    expect(full.sent).toEqual([])
    expect(full.warn.join()).toContain(UID_MAP)
    // No answer is not a failure, but it leaves a line.
    const unknown = await run({ sandbox: undefined }, { status: 'unknown', detail: 'timeout' })
    expect(unknown.sent).toEqual([])
    expect(unknown.warn).toHaveLength(1)
  })

  test('[#36] a probe that fails is unknown: the refused full access is still reported', async () => {
    for (const probe of [() => Promise.reject(new Error('spawn EAGAIN')), () => { throw new Error('spawn EAGAIN') }]) {
      const sent: string[] = []
      const warn: string[] = []
      await reportSandboxAtStartup({
        decision: { sandbox: 'workspace-write', fallback: LAUNCHER }, probe, repo: '/srv/b', unitName: 'my.service',
        info: () => undefined, warn: text => { warn.push(text) }, sendOwner: async text => { sent.push(text) },
      })
      expect(sent).toHaveLength(1)
      expect(sent[0]).toContain(LAUNCHER)
      expect(sent[0]).not.toContain(DEAD)
      expect(warn.join('\n')).toContain('not verified: spawn EAGAIN')
    }
  })
})

describe('which bwrap the fix is for (Codex takes bwrap from PATH first, its bundled copy second)', () => {
  const host = (over: Partial<SandboxHost> = {}): SandboxHost => ({ restricted: true, profiled: false, uid: 1001, ...over })
  const bundled = { path: '/home/a/codex/bwrap', owner: 'self' } as const
  const system = { path: '/usr/bin/bwrap', owner: 'root' } as const
  const REPLACEABLE = 'может заменить сам пользователь бота'

  test('[#36] a root-owned bwrap on PATH gets the profile, with the caveat for a root-owned file', () => {
    const fix = sandboxFix(userns, host({ onPath: system, bundled }))
    expect(fix).toContain('"/usr/bin/bwrap" flags=(unconfined)')
    expect(fix).toContain('/etc/apparmor.d/krotov-codex-bwrap-system')
    expect(fix).not.toContain('apt-get')
    expect(fix).not.toContain(bundled.path)
    expect(fix).not.toContain(REPLACEABLE)
    expect(fix).toContain('любой пользователь сервера')
  })

  test('[#36] without bwrap on PATH the line installs the system one first', () => {
    const fix = sandboxFix(userns, host({ bundled }))
    expect(fix).toContain('sudo apt-get install -y bubblewrap && printf ')
    expect(fix).toContain('"/usr/bin/bwrap" flags=(unconfined)')
    expect(fix).not.toContain(bundled.path)
    expect(fix).not.toContain('\n')
    // A distribution profile for /usr/bin/bwrap is already there: a second one for the same file would conflict.
    const profiled = sandboxFix(userns, host({ profiled: true, bundled }))
    expect(profiled).toContain('sudo apt-get install -y bubblewrap')
    expect(profiled).not.toContain('apparmor_parser')
  })

  test('[#36] a system bwrap that fails with its profile in place: Codex fell back to the bundled copy', () => {
    const own = sandboxFix(userns, host({ onPath: system, profiled: true, bundled }))
    expect(own).toContain(`"${bundled.path}" flags=(unconfined)`)
    expect(own).toContain('krotov-codex-bwrap-1001')
    expect(own).toContain(REPLACEABLE)
    // A Codex installed by root: the bot cannot replace the file, so the caveat must not say so.
    const root = sandboxFix(userns, host({ onPath: system, profiled: true, bundled: { path: '/opt/codex/bwrap', owner: 'root' } }))
    expect(root).toContain('"/opt/codex/bwrap" flags=(unconfined)')
    expect(root).not.toContain(REPLACEABLE)
    // A file a third user can replace gets no profile.
    const other = sandboxFix(userns, host({ onPath: system, profiled: true, bundled: { path: '/home/b/bwrap', owner: 'other' } }))
    expect(other).not.toContain('apparmor_parser')
    expect(other).toContain('README')
  })

  test('[#36] a bwrap on PATH that is not root-owned shadows the system one', () => {
    const own = sandboxFix(userns, host({ onPath: { path: '/home/a/bin/bwrap', owner: 'self' } }))
    expect(own).toContain('"/home/a/bin/bwrap" flags=(unconfined)')
    expect(own).toContain(REPLACEABLE)
    expect(sandboxFix(userns, host({ onPath: { path: '/home/b/bwrap', owner: 'other' } }))).not.toContain('apparmor_parser')
  })

  test('[#36] no AppArmor advice on a host without the Ubuntu restriction', () => {
    expect(sandboxFix(userns, host({ restricted: false, onPath: system }))).not.toContain('apparmor_parser')
  })

  test('[#36] the owner of a bwrap file is read from the real file and every directory above it', () => {
    const dir = temp()
    const file = join(dir, 'bwrap')
    writeFileSync(file, '', { mode: 0o755 })
    symlinkSync(file, join(dir, 'link'))
    expect(bwrapFile(join(dir, 'link'))).toEqual({ path: realpathSync(file), owner: 'self' })
    expect(bwrapFile('/bin/sh')?.owner).toBe('root')
    expect(bwrapFile(join(dir, 'absent'))).toBeUndefined()
    expect(bwrapFile(null)).toBeUndefined()
  })

  test('[#36] a bwrap that its group or anyone else can replace gets no profile, even when the bot owns it', () => {
    const bin = join(temp(), 'bin')
    const file = join(bin, 'bwrap')
    mkdirSync(bin)
    writeFileSync(file, '')
    const found = (directory: number, executable: number) => {
      for (const [path, mode] of [[bin, directory], [file, executable]] as const) {
        // Not chmodSync: the one of Bun drops the sticky bit.
        Bun.spawnSync(['chmod', mode.toString(8), path])
        expect(statSync(path).mode & 0o7777).toBe(mode)
      }
      const onPath = bwrapFile(file)
      if (!onPath) throw new Error('bwrap not found')
      return { owner: onPath.owner, offered: sandboxFix(userns, host({ onPath })).includes('apparmor_parser') }
    }
    const safe = { owner: 'self', offered: true } as const
    const replaceable = { owner: 'other', offered: false } as const
    expect(found(0o755, 0o755)).toEqual(safe)
    expect(found(0o775, 0o755)).toEqual(replaceable)
    expect(found(0o757, 0o755)).toEqual(replaceable)
    expect(found(0o755, 0o775)).toEqual(replaceable)
    expect(found(0o755, 0o757)).toEqual(replaceable)
    // The sticky bit protects the entries of a directory, not the content of a file.
    expect(found(0o1777, 0o755)).toEqual(safe)
    expect(found(0o755, 0o1775)).toEqual(replaceable)
  })
})

describe('AppArmor profile for the bundled bwrap', () => {
  test('[#36] the bundled bwrap is found next to the real codex file, through the PATH symlink', () => {
    const dir = temp()
    const scope = join(dir, 'lib/node_modules/@openai')
    mkdirSync(join(scope, 'codex/bin'), { recursive: true })
    mkdirSync(join(scope, 'codex-linux-x64/vendor/any'), { recursive: true })
    const bwrap = join(scope, 'codex-linux-x64/vendor/any/bwrap')
    writeFileSync(join(scope, 'codex/bin/codex.js'), '')
    writeFileSync(bwrap, '', { mode: 0o755 })
    symlinkSync(join(scope, 'codex/bin/codex.js'), join(dir, 'codex'))
    expect(findBundledBwrap(join(dir, 'codex'))).toBe(bwrap)
    expect(findBundledBwrap(null)).toBeUndefined()
    expect(findBundledBwrap(join(dir, 'absent'))).toBeUndefined()
  })

  test('[#36] the sudo line loads a userns profile for exactly that path', () => {
    const line = bwrapProfileCommand('/home/a/x/bwrap', 1001)
    expect(line?.split('\n')).toHaveLength(1)
    expect(line).toContain('profile krotov-codex-bwrap-1001 "/home/a/x/bwrap" flags=(unconfined) {')
    expect(line).toContain("'  userns,'")
    expect(line).toContain('sudo tee /etc/apparmor.d/krotov-codex-bwrap-1001')
    expect(line).toEndWith('sudo apparmor_parser -r /etc/apparmor.d/krotov-codex-bwrap-1001')
    // Glob, quote and line-break characters would widen or break the profile.
    for (const path of ['/home/*/bwrap', '/home/a"b/bwrap', "/home/a'b/bwrap", '/home/a\nb/bwrap', '/home/@{x}/bwrap', 'bwrap']) {
      expect(bwrapProfileCommand(path, 1001)).toBeUndefined()
    }
  })
})

describe('doctor and the installers', () => {
  const doctor = (env: NodeJS.ProcessEnv, probe: SandboxProbe) => runDoctor({
    HOME: temp(), TELEGRAM_WORKSPACE_ROOT: temp(), TELEGRAM_STATE_DIR: temp(), TELEGRAM_BOT_TOKEN: '1:a',
    TELEGRAM_ALLOWED_USER_IDS: '1', TELEGRAM_ALLOWED_CHAT_IDS: '1', ...env,
  }, {
    checkCodex: () => ({ status: 'ok', message: 'ok' }), telegram: async () => null, ownerInstructionChecks: () => [],
    sandboxProbe: async () => probe,
  })

  test('[#36] doctor shows a dead sandbox as a non-blocking error on one line', async () => {
    const found = (await doctor({}, userns)).find(check => check.message.includes(DEAD))
    expect(found).toMatchObject({ status: 'error', blocking: false })
    expect(found?.message).not.toContain('\n')
    const full = await doctor({ KROT_CODEX_SANDBOX: 'danger-full-access' }, userns)
    expect(full.find(check => check.message.includes(UID_MAP))?.status).toBe('warning')
    const refused = await doctor({ KROT_CODEX_SANDBOX: 'danger-full-access', KROT_CODEX_SANDBOX_FALLBACK: 'x' }, userns)
    expect(refused.find(check => check.message.includes(UID_MAP))?.status).toBe('error')
    // install.sh has no --full-access option: the fix must be a command that works.
    expect(refused.find(check => check.message.includes('отключён при запуске'))?.message).not.toContain('--full-access')
  })

  test('[#36] the final check prints the sudo line of a stale launcher and asks for action', async () => {
    const stale = async () => ({ why: LAUNCHER, command: 'sudo install STAGED' })
    const custom = async () => ({ why: LAUNCHER, command: 'sudo install STAGED', manual: 'СВЕРИТЬ ВРУЧНУЮ' })
    const ok = async (): Promise<SandboxProbe> => ({ status: 'ok' })
    const full = { KROT_CODEX_HOOKS: '1', KROT_CODEX_SANDBOX: 'danger-full-access' }
    const lines = await finalCheck(full, '/srv/b', { stale, probe: ok })
    expect(lines).toContain('sudo install STAGED')
    expect(lines.join('\n')).toContain('ТРЕБУЕТСЯ ДЕЙСТВИЕ')
    expect(lines.join('\n')).toContain(LAUNCHER)
    expect(lines.join('\n')).not.toContain('СВЕРИТЬ')
    expect(await finalCheck(full, '/srv/b', { stale: custom, probe: ok })).toContain('СВЕРИТЬ ВРУЧНУЮ')
    expect(await finalCheck(full, '/srv/b', { stale: async () => undefined, probe: ok })).toEqual([])
    // No line is safe to print: only the manual step, without the promise of a line.
    const manualOnly = await finalCheck(full, '/srv/b', { stale: async () => ({ why: LAUNCHER, manual: 'СВЕРИТЬ ВРУЧНУЮ' }), probe: ok })
    expect(manualOnly).toContain('1. СВЕРИТЬ ВРУЧНУЮ')
    expect(manualOnly.join('\n')).not.toContain('одну строку')
    expect(manualOnly.every(line => typeof line === 'string')).toBe(true)
    // --no-hooks: the pack in /etc/codex is not this bridge's.
    expect(await finalCheck({}, '/srv/b', { stale, probe: ok })).toEqual([])
    expect((await finalCheck({}, '/srv/b', { stale, probe: async () => userns })).join('\n')).toContain(DEAD)
    // Full access with current guards does not use the sandbox for the owner's turns.
    expect(await finalCheck(full, '/srv/b', { stale: async () => undefined, probe: async () => userns })).toEqual([])
  })

  test('[#36] the final check script exits 3 with the banner when Codex cannot run a sandboxed command', () => {
    const dir = temp()
    const run = (answer: object) => {
      writeFileSync(join(dir, 'codex'), `#!${process.execPath}
import { createInterface } from 'node:readline'
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line)
  if (id !== undefined) console.log(JSON.stringify({ id, result: method === 'command/exec' ? ${JSON.stringify(answer)} : {} }))
}
`, { mode: 0o755 })
      const result = Bun.spawnSync([process.execPath, '--no-env-file', join(import.meta.dir, '../../scripts/setup-final-check.ts')], {
        cwd: dir, stdout: 'pipe', stderr: 'pipe', env: { PATH: `${dir}:/usr/bin:/bin`, HOME: dir, TELEGRAM_WORKSPACE_ROOT: dir },
      })
      return { code: result.exitCode, text: result.stdout.toString() }
    }
    const dead = run({ exitCode: 1, stdout: '', stderr: UID_MAP })
    expect(dead.code).toBe(3)
    expect(dead.text).toContain('ТРЕБУЕТСЯ ДЕЙСТВИЕ')
    expect(dead.text).toContain(UID_MAP)
    expect(run({ exitCode: 0, stdout: '', stderr: '' })).toEqual({ code: 0, text: '' })
  })
})
