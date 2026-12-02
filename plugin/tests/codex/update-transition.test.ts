// Issue #36: the first update to the release with the final check is run by the OLD update.sh, which knows
// nothing about it. The old updater does run the new release's doctor in the staged copy, so that doctor
// must say what to do next. tests/fixtures/updater-cbf0db4 is update.sh and setup-common.sh of that commit,
// byte for byte; the new release is this source tree.
// Issue #38: that staged doctor must also accept user-level hooks, which name the live checkout.
import { afterEach, expect, test } from 'bun:test'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { installHooks, managedToml, PACK_EVENTS, packCommand } from '../../../codex-hooks/src/install.js'
import { NO_NETWORK } from './no-network.js'

const source = resolve(import.meta.dir, '../../..')
const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const RERUN = 'запусти ./update.sh ещё раз'
const BANNER = 'ТРЕБУЕТСЯ ДЕЙСТВИЕ'
const HOOKS_MISSING = 'не установлены или устарели'
const preload = join(import.meta.dir, 'fake-telegram-preload.ts')

// hooks: 'user' = the pack only in ~/.codex/hooks.json, registered and trusted for the directory `hooksOf`
// (default: the installed copy).
function setup({ hooks, hooksOf = 'repo', sandbox = { exitCode: 0, stdout: '', stderr: '' } }:
  { hooks: boolean | 'user'; hooksOf?: string; sandbox?: object }) {
  const root = mkdtempSync(join(tmpdir(), 'krot-update-transition-'))
  dirs.push(root)
  const [bin, home, repo, remote, publisher, etc] = ['bin', 'home', 'repo', 'remote.git', 'publisher', 'etc-codex'].map(name => join(root, name)) as
    [string, string, string, string, string, string]
  for (const dir of [bin, home, join(root, 'workspace'), join(root, 'state')]) mkdirSync(dir, { mode: 0o700 })
  const env = {
    ...NO_NETWORK, PATH: `${bin}:/usr/bin:/bin`, HOME: home, TMPDIR: root, FAKE_TELEGRAM_DIR: root,
    GIT_AUTHOR_NAME: 'Update test', GIT_AUTHOR_EMAIL: 'test@example.test', GIT_COMMITTER_NAME: 'Update test', GIT_COMMITTER_EMAIL: 'test@example.test',
  }
  const codexHome = join(home, '.codex')
  const userPack = { hooksFile: join(codexHome, 'hooks.json'), paths: { codexHome, configFile: join(home, 'codex-hooks.json'),
    bun: process.execPath, main: join(root, hooksOf, 'codex-hooks/src/main.ts') } }
  // The installed dependencies stand in for `bun install`; the release's own tests are not run again.
  // `run doctor` and the final check are the real scripts, with Telegram answered by the preload.
  writeFileSync(join(bin, 'bun'), `#!/usr/bin/env bash
real=(${JSON.stringify(process.execPath)} --preload ${JSON.stringify(preload)})
case "$*" in
  install*) ln -sfn ${JSON.stringify(join(source, 'plugin', 'node_modules'))} node_modules ;;
  *' test '*|*' build '*) ;;
  # The real package script, so that the doctor has the parent process it has in production (preload: bunfig.toml below).
  *'run doctor')
    printf '%s\\n' "\${KROT_LIVE_CHECKOUT-}" >> ${JSON.stringify(join(root, 'live-checkout.log'))}
    exec ${JSON.stringify(process.execPath)} "$@" ;;
  *setup-final-check.ts) exec "\${real[@]}" "$@" ;;
  *) exec ${JSON.stringify(process.execPath)} "$@" ;;
esac
`, { mode: 0o755 })
  writeFileSync(join(bin, 'codex'), `#!${process.execPath}
import { createInterface } from 'node:readline'
if (process.argv[2] === 'login') { console.log('Logged in using ChatGPT'); process.exit(0) }
if (process.argv[3] === '--help') process.exit(0)
// Codex loads the root pack whatever release its launcher is from.
const listed = ${JSON.stringify(hooks === 'user' ? PACK_EVENTS.map(eventName => ({
    eventName, sourcePath: userPack.hooksFile, command: packCommand(userPack.paths, eventName), trustStatus: 'trusted',
  })) : PACK_EVENTS.map(eventName => ({
    eventName, sourcePath: `${etc}/requirements.toml`, command: `'${etc}/hooks/run' ${eventName}`,
    handlerType: 'command', isManaged: true, source: 'system', enabled: true, trustStatus: 'managed',
  })))}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line)
  if (id !== undefined) console.log(JSON.stringify({ id, result: method === 'command/exec' ? ${JSON.stringify(sandbox)}
    : method === 'hooks/list' ? { data: listed } : {} }))
}
`, { mode: 0o755 })
  const run = (cwd: string, ...cmd: string[]) => {
    const result = Bun.spawnSync(cmd, { cwd, env, stdout: 'pipe', stderr: 'pipe' })
    return { code: result.exitCode, text: result.stdout.toString() + result.stderr.toString() }
  }
  const git = (cwd: string, ...args: string[]) => {
    const result = run(cwd, 'git', ...args)
    if (result.code !== 0) throw new Error(result.text)
    return result.text.trim()
  }
  // The installed copy: the old updater.
  cpSync(join(source, 'plugin/tests/fixtures/updater-cbf0db4'), repo, { recursive: true })
  if (hooks === 'user') {
    mkdirSync(dirname(userPack.paths.main), { recursive: true })
    writeFileSync(userPack.paths.main, '// the old release\n')
    installHooks(userPack.paths)
  }
  writeFileSync(join(repo, '.gitignore'), 'plugin/.env\nplugin/node_modules\n')
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'old release')
  git(root, 'clone', '-q', '--bare', repo, remote)
  git(repo, 'remote', 'add', 'origin', remote)
  git(repo, 'config', 'branch.main.remote', 'origin')
  git(repo, 'config', 'merge.stat', 'false')
  git(repo, 'config', 'branch.main.merge', 'refs/heads/main')
  writeFileSync(join(repo, 'plugin', '.env'), ['TELEGRAM_BOT_TOKEN=123456:TEST-token', 'TELEGRAM_EXPECTED_BOT_ID=123456',
    'TELEGRAM_ALLOWED_USER_IDS=42', 'TELEGRAM_ALLOWED_CHAT_IDS=42', `TELEGRAM_WORKSPACE_ROOT=${join(root, 'workspace')}`,
    `TELEGRAM_STATE_DIR=${join(root, 'state')}`, 'KROT_CODEX_APPROVAL_MODE=never',
    ...(hooks ? ['KROT_CODEX_HOOKS=1'] : []), ...(hooks === true ? ['KROT_CODEX_SANDBOX=danger-full-access'] : []), ''].join('\n'), { mode: 0o600 })
  // The new release: this tree, with the test's directory in place of /etc/codex.
  git(root, 'clone', '-q', remote, publisher)
  for (const path of ['update.sh', 'plugin/scripts', 'plugin/src', 'plugin/vendor', 'plugin/package.json', 'codex-hooks', 'codex-brain']) {
    cpSync(join(source, path), join(publisher, path), { recursive: true })
  }
  // The fake codex is a bun process in the same directory, without FAKE_TELEGRAM_DIR: it needs no preload.
  const doctorPreload = join(root, 'doctor-preload.ts')
  writeFileSync(doctorPreload, `if (process.env.FAKE_TELEGRAM_DIR) await import(${JSON.stringify(preload)})\n`)
  writeFileSync(join(publisher, 'plugin/bunfig.toml'), `preload = [${JSON.stringify(doctorPreload)}]\n`)
  const installer = join(publisher, 'codex-hooks/src/install.ts')
  const text = readFileSync(installer, 'utf8')
  writeFileSync(installer, text.replace("ETC_CODEX = '/etc/codex'", `ETC_CODEX = ${JSON.stringify(etc)}`))
  expect(readFileSync(installer, 'utf8')).not.toBe(text)
  const publish = (message: string) => {
    git(publisher, 'add', '.')
    git(publisher, 'commit', '-qm', message)
    git(remote, 'fetch', '-q', publisher, 'main:main')
    return git(publisher, 'rev-parse', 'HEAD')
  }
  // What the old release's sudo line left in /etc/codex.
  const oldRootPack = () => {
    mkdirSync(join(etc, 'hooks'), { recursive: true })
    writeFileSync(join(etc, 'requirements.toml'), managedToml(join(etc, 'hooks')))
    for (const name of ['run', 'bun', 'codex-hooks.js', 'bunfig.toml', 'bridge-uid']) writeFileSync(join(etc, 'hooks', name), `old ${name}\n`)
    for (const dir of [etc, join(etc, 'hooks')]) chmodSync(dir, 0o755)
  }
  // The new release's doctor in an exported copy (no .git) of what the installed copy has fetched, started as
  // an updater of v0.6.3 starts it unless the test says otherwise.
  const exported = join(root, 'exported')
  const stagedDoctor = ({ envFile = join(repo, 'plugin/.env'), args = [`--env-file=${envFile}`, 'run', 'doctor'], argv0 = 'bun', variables = {} }:
    { envFile?: string; args?: string[]; argv0?: string; variables?: Record<string, string> } = {}) => {
    if (!existsSync(exported)) {
      git(repo, 'fetch', '-q', '--', 'origin')
      cpSync(publisher, exported, { recursive: true, filter: path => path !== join(publisher, '.git') })
      symlinkSync(join(source, 'plugin', 'node_modules'), join(exported, 'plugin', 'node_modules'))
    }
    const result = Bun.spawnSync([process.execPath, ...args],
      { argv0, cwd: join(exported, 'plugin'), env: { ...env, ...variables }, stdout: 'pipe', stderr: 'pipe' })
    const text = result.stdout.toString() + result.stderr.toString()
    // Decided by the hooks check alone; any other outcome is a broken test and shows its output.
    if (result.exitCode === 0 && text.includes('Codex им доверяет')) return 'accepted'
    return result.exitCode === 1 && text.includes(HOOKS_MISSING) && text.includes('Ошибок: 1.') ? 'refused' : text
  }
  // KROT_LIVE_CHECKOUT of every staged doctor so far; empty = the updater did not pass it.
  const passedCheckouts = () => readFileSync(join(root, 'live-checkout.log'), 'utf8').trimEnd().split('\n')
  return { root, git, exported, userPack, stagedDoctor, passedCheckouts, home, repo, publisher, etc, publish, oldRootPack, update: () => run(repo, 'bash', './update.sh'), head: () => git(repo, 'rev-parse', 'HEAD') }
}

test('[#36] the old updater shows the rerun notice of the staged doctor, and the rerun prints the sudo line with exit 3', () => {
  const { home, repo, publisher, etc, publish, oldRootPack, update, head } = setup({ hooks: true })
  oldRootPack()
  const release = publish('new release')

  const first = update()
  // The old updater applies the release and knows no exit code 3: only the notice can tell.
  expect(first.code, first.text).toBe(0)
  expect(head()).toBe(release)
  expect(first.text).toContain(RERUN)
  expect(first.text).toContain(etc)
  expect(first.text.indexOf(RERUN)).toBeLessThan(first.text.indexOf('Обновление готово'))
  // The staged doctor only reads: the update could still be refused after it.
  expect(existsSync(join(home, '.codex', 'managed-hooks'))).toBe(false)
  expect(first.text).not.toContain('sudo install -D')

  const second = update()
  expect(second.text).toContain('Копия уже актуальна')
  expect(second.text).toContain(BANNER)
  expect(second.text).toContain(`sudo install -D -o root -g root -m 0755 '${join(home, '.codex', 'managed-hooks', 'run')}' '${etc}/hooks/run'`)
  expect(second.code, second.text).toBe(3)

  // From here on the new updater runs: the banner itself comes last, so no notice asks for a rerun.
  writeFileSync(join(publisher, 'next'), 'release')
  publish('next release')
  const third = update()
  expect(third.code, third.text).toBe(3)
  expect(existsSync(join(repo, 'next'))).toBe(true)
  expect(third.text).toContain(BANNER)
  expect(third.text).not.toContain(RERUN)
}, 60_000)

test('[#36] the old updater shows no rerun notice when nothing is left for an administrator', () => {
  const { publish, update, head } = setup({ hooks: false })
  const release = publish('new release')
  const result = update()
  expect(result.code, result.text).toBe(0)
  expect(head()).toBe(release)
  expect(result.text).not.toContain(RERUN)
}, 60_000)

test('[#36] the old updater shows the rerun notice for a sandbox that runs nothing, without any hooks', () => {
  const { publish, update } = setup({ hooks: false, sandbox: { exitCode: 1, stdout: '', stderr: 'bwrap: setting up uid map: Permission denied' } })
  publish('new release')
  const first = update()
  expect(first.code, first.text).toBe(0)
  expect(first.text).toContain(RERUN)
  const second = update()
  expect(second.code, second.text).toBe(3)
  expect(second.text).toContain('setting up uid map')
}, 60_000)

test('[#38] an install with only user-level hooks updates: first by the old updater, then by the new one', () => {
  const { repo, publisher, publish, update, head, passedCheckouts } = setup({ hooks: 'user' })
  const release = publish('new release')
  const first = update()
  expect(first.text).not.toContain(HOOKS_MISSING)
  expect(first.text).toContain('Codex им доверяет')
  expect(first.code, first.text).toBe(0)
  expect(head()).toBe(release)

  writeFileSync(join(publisher, 'next'), 'release')
  const next = publish('next release')
  const second = update()
  expect(second.text).not.toContain(HOOKS_MISSING)
  expect(head(), second.text).toBe(next)
  // The old updater cannot name the live checkout, the new one does.
  expect(passedCheckouts()).toEqual(['', repo])
}, 60_000)

test('[#38] user-level hooks of another checkout still stop the update', () => {
  const { root, repo, userPack, publish, update, head } = setup({ hooks: 'user' })
  const other = join(root, 'other/codex-hooks/src/main.ts')
  mkdirSync(join(root, 'other/codex-hooks/src'), { recursive: true })
  writeFileSync(other, '// another copy\n')
  installHooks({ ...userPack.paths, main: other })
  const old = head()
  publish('new release')
  const result = update()
  expect(result.code).toBe(1)
  expect(result.text).toContain(HOOKS_MISSING)
  expect(head()).toBe(old)
  expect(existsSync(join(repo, 'codex-hooks/src/install.ts'))).toBe(false)
}, 60_000)

test('[#38] KROT_LIVE_CHECKOUT is accepted only when it is the checkout the updater updates', () => {
  const { root, exported, repo, publish, stagedDoctor } = setup({ hooks: 'user' })
  publish('new release')
  const alias = join(root, 'alias')
  symlinkSync(repo, alias)
  // Outside the live checkout, so that the command line of the doctor does not name it.
  const envFile = join(root, 'settings.env')
  cpSync(join(repo, 'plugin/.env'), envFile)
  const live = (value: string) => stagedDoctor({ variables: { KROT_LIVE_CHECKOUT: value } })
  expect({
    same: live(repo),
    'same through a symlink': live(alias),
    empty: live(''),
    relative: live(relative(join(exported, 'plugin'), repo)),
    missing: live(join(root, 'missing')),
    file: live(join(repo, 'update.sh')),
    'launcher names no checkout': stagedDoctor({ envFile, variables: { KROT_LIVE_CHECKOUT: repo } }),
  }).toEqual({
    same: 'accepted', 'same through a symlink': 'accepted',
    empty: 'refused', relative: 'refused', missing: 'refused', file: 'refused', 'launcher names no checkout': 'refused',
  })
  // A doctor inside a git checkout is a live one: it checks the hooks of its own copy, whatever the variable says.
  mkdirSync(join(exported, '.git'))
  expect(live(repo)).toBe('refused')
}, 60_000)

test('[#38] KROT_LIVE_CHECKOUT cannot put trusted hooks of another directory in place of the updated checkout', () => {
  const { root, git, repo, publish, stagedDoctor } = setup({ hooks: 'user', hooksOf: 'other' })
  publish('new release')
  const other = join(root, 'other')
  const mismatch = () => stagedDoctor({ variables: { KROT_LIVE_CHECKOUT: other } })
  const plain = mismatch()
  // A git checkout of the same project is still not the one being updated.
  git(root, 'clone', '-q', repo, 'clone')
  cpSync(join(root, 'clone/.git'), join(other, '.git'), { recursive: true })
  expect({ plain, clone: mismatch() }).toEqual({ plain: 'refused', clone: 'refused' })
}, 60_000)

test('[#38] without KROT_LIVE_CHECKOUT only the exact command line of an updater names the checkout', () => {
  const { root, exported, repo, publish, stagedDoctor } = setup({ hooks: 'user' })
  publish('new release')
  const envFile = join(repo, 'plugin/.env')
  const settings = join(root, 'settings.env')
  cpSync(envFile, settings)
  expect({
    updater: stagedDoctor(),
    'relative path': stagedDoctor({ envFile: relative(join(exported, 'plugin'), envFile) }),
    'path with ..': stagedDoctor({ envFile: `${repo}/plugin/../plugin/.env` }),
    'two env files': stagedDoctor({ args: [`--env-file=${envFile}`, `--env-file=${settings}`, 'run', 'doctor'] }),
    'other order': stagedDoctor({ args: ['run', `--env-file=${envFile}`, 'doctor'] }),
    'extra argument': stagedDoctor({ args: [`--env-file=${envFile}`, 'run', 'doctor', '--verbose'] }),
    'too long': stagedDoctor({ argv0: `/${'x'.repeat(20_000)}/bun` }),
  }).toEqual({
    updater: 'accepted', 'relative path': 'refused', 'path with ..': 'refused', 'two env files': 'refused',
    'other order': 'refused', 'extra argument': 'refused', 'too long': 'refused',
  })
}, 60_000)

test('[#38] the directory on the command line must be a git worktree that fetched the staged release', () => {
  const { root, git, repo, publish, stagedDoctor } = setup({ hooks: 'user', hooksOf: 'other' })
  publish('new release')
  const other = join(root, 'other')
  const envFile = join(other, 'plugin/.env')
  mkdirSync(join(other, 'plugin'))
  cpSync(join(repo, 'plugin/.env'), envFile)
  mkdirSync(join(other, '.git'))
  const marker = stagedDoctor({ envFile })
  // Git's own variables must not lend the marker a real repository.
  const borrowed = stagedDoctor({ envFile, variables: { GIT_DIR: join(repo, '.git'), GIT_WORK_TREE: other } })
  rmSync(join(other, '.git'), { recursive: true })
  git(other, 'init', '-q', '-b', 'main')
  git(other, 'add', 'codex-hooks')
  git(other, 'commit', '-qm', 'unrelated')
  expect({ marker, borrowed, unrelated: stagedDoctor({ envFile }) })
    .toEqual({ marker: 'refused', borrowed: 'refused', unrelated: 'refused' })
}, 60_000)

test('[#38] the staged copy must be the fetched release, and the checkout must fast-forward to it', () => {
  const { git, exported, repo, publish, stagedDoctor } = setup({ hooks: 'user' })
  publish('new release')
  const updater = stagedDoctor()
  // KROT_UPDATE_BRANCH: the automatic update takes a branch that is not the upstream, known only as FETCH_HEAD.
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
  const otherBranch = stagedDoctor()
  const file = join(exported, 'update.sh')
  const text = readFileSync(file, 'utf8')
  writeFileSync(file, text + '# not in the release\n')
  const changed = stagedDoctor()
  writeFileSync(file, text)
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'local commit')
  expect({ updater, otherBranch, changed, diverged: stagedDoctor() })
    .toEqual({ updater: 'accepted', otherBranch: 'accepted', changed: 'refused', diverged: 'refused' })
}, 60_000)
