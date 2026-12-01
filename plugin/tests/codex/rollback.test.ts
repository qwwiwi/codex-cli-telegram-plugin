import { afterEach, expect, test } from 'bun:test'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// R3 item 6: a tested rollback from the single-session branch to the build before it (a59fb02 live).
// update.sh only fast-forwards, so it cannot move a copy back; rollback.sh does it explicitly: drained inbox,
// ingress stopped (the service), state backup, guest log kept, a local branch at the old commit, restart.

const source = resolve(import.meta.dir, '../../..')
const temporary: string[] = []

afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function command(cwd: string, env: NodeJS.ProcessEnv, ...cmd: string[]) {
  const result = Bun.spawnSync(cmd, { cwd, env, stdout: 'pipe', stderr: 'pipe' })
  return { code: result.exitCode, text: result.stdout.toString() + result.stderr.toString() }
}

function fixture(inbox: unknown) {
  const root = mkdtempSync(join(tmpdir(), 'krotov-rollback-test-'))
  temporary.push(root)
  const repo = join(root, 'repo')
  const bin = join(root, 'bin')
  const home = join(root, 'home')
  const state = join(root, 'state', 'tyrande')
  mkdirSync(join(repo, 'plugin/scripts'), { recursive: true })
  mkdirSync(bin)
  mkdirSync(home)
  mkdirSync(state, { recursive: true })
  for (const file of ['rollback.sh', 'update.sh', 'plugin/scripts/setup-common.sh']) cpSync(join(source, file), join(repo, file))
  writeFileSync(join(repo, '.gitignore'), 'plugin/.env\nplugin/node_modules/\n')
  writeFileSync(join(repo, 'plugin/bun.lock'), 'fixture')
  writeFileSync(join(repo, 'plugin/version.txt'), 'old build\n')
  writeFileSync(join(repo, 'plugin/.env'), 'TELEGRAM_STATE_DIR=' + state + '\nTELEGRAM_BOT_TOKEN=never-printed\n', { mode: 0o600 })
  writeFileSync(join(state, 'codex-inbox.json'), JSON.stringify(inbox))
  writeFileSync(join(state, 'codex-guests.log'), 'guest-thread-1\nguest-thread-2\n')
  writeFileSync(join(state, 'codex-thread.json'), JSON.stringify('main'))
  const calls = join(root, 'calls')
  const env = {
    PATH: bin + ':/usr/bin:/bin', HOME: home, SETUP_CALLS: calls, SETUP_REAL_BUN: process.execPath,
    SETUP_REPO: join(repo, 'plugin'), SETUP_ACTIVE: join(root, 'active'),
    GIT_AUTHOR_NAME: 'Rollback test', GIT_AUTHOR_EMAIL: 'test@example.test',
    GIT_COMMITTER_NAME: 'Rollback test', GIT_COMMITTER_EMAIL: 'test@example.test',
  }
  const stub = (name: string, body: string) => writeFileSync(join(bin, name), '#!/usr/bin/env bash\n' + body + '\n', { mode: 0o700 })
  stub('bun', `printf 'bun %s\\n' "$*" >> "$SETUP_CALLS"
if [[ "$1" == --no-env-file && ( "$2" == -e || "$3" == -e ) ]]; then exec "$SETUP_REAL_BUN" "$@"; fi
exit 0`)
  stub('codex', 'exit 0')
  // Only the configured user unit (SETUP_UNIT) exists and is bound to this copy; is-active follows start/stop.
  // Any other unit name fails like a missing unit, so a script that queries the default unit is caught.
  stub('systemctl', `printf 'systemctl %s\\n' "$*" >> "$SETUP_CALLS"
[[ "\${@: -1}" == "\${SETUP_UNIT:-krotov-telegram.service}" ]] || exit 5
case "$*" in
  *'show --property=WorkingDirectory'*) printf '%s\\n' "$SETUP_REPO" ;;
  *' stop '*) rm -f "$SETUP_ACTIVE"; [[ -z ${'${SETUP_FILL_ON_STOP:-}'} ]] || cp "$SETUP_FILL_ON_STOP" "$(dirname "$SETUP_FILL_ON_STOP")/codex-inbox.json" ;;
  *' start '*) : > "$SETUP_ACTIVE" ;;
  *' is-active '*) [[ -e $SETUP_ACTIVE ]] ;;
esac`)
  writeFileSync(env.SETUP_ACTIVE, '')
  const git = (...args: string[]) => {
    const result = command(repo, env, 'git', ...args)
    if (result.code !== 0) throw Error(result.text)
    return result.text.trim()
  }
  git('init', '-q', '-b', 'v063-deploy')
  git('add', '.')
  git('commit', '-qm', 'old build')
  const old = git('rev-parse', 'HEAD')
  git('switch', '-qc', 'feature/single-session')
  writeFileSync(join(repo, 'plugin/version.txt'), 'single session\n')
  git('commit', '-qam', 'single session')
  const head = git('rev-parse', 'HEAD')
  return { root, repo, env, git, state, old, head, calls }
}

const drained = { ready: [], albums: {}, accepted: [5, 6] }

test('R3-A6: rollback moves a drained copy back to the old commit with ingress stopped, a state backup and the guest log kept', () => {
  const { root, repo, env, git, state, old, calls } = fixture(drained)
  const result = command(repo, env, 'bash', './rollback.sh', '--to', old)
  expect(result.code, result.text).toBe(0)
  expect(result.text).not.toContain('never-printed')
  expect(git('rev-parse', 'HEAD')).toBe(old)
  expect(readFileSync(join(repo, 'plugin/version.txt'), 'utf8')).toBe('old build\n')
  expect(git('symbolic-ref', '--short', 'HEAD')).toBe('rollback/' + old.slice(0, 12))
  // The single-session branch is untouched: rolling forward again is a plain switch.
  expect(git('rev-parse', 'feature/single-session')).not.toBe(old)
  expect(readFileSync(join(state, 'codex-guests.log'), 'utf8')).toBe('guest-thread-1\nguest-thread-2\n')
  const backups = readdirSync(join(root, 'state')).filter(name => name.startsWith('tyrande.before-rollback-') && name.endsWith('.tar.gz'))
  expect(backups).toHaveLength(1)
  const listing = command(root, env, 'tar', '-tzf', join(root, 'state', backups[0]!))
  expect(listing.text).toContain('tyrande/codex-guests.log')
  expect(listing.text).toContain('tyrande/codex-inbox.json')
  const log = readFileSync(calls, 'utf8').split('\n')
  const stop = log.findIndex(line => line.startsWith('systemctl') && line.includes(' stop '))
  const install = log.findIndex(line => line.includes('bun install'))
  const start = log.findIndex(line => line.startsWith('systemctl') && line.includes(' start '))
  expect(stop).toBeGreaterThanOrEqual(0)
  expect(install).toBeGreaterThan(stop)
  expect(start).toBeGreaterThan(install)
  expect(existsSync(env.SETUP_ACTIVE)).toBe(true)
})

test('review rollback.sh:48 a copy bound only to a custom unit looks up, stops and starts that unit', () => {
  const { repo, env, git, old, calls } = fixture(drained)
  const envFile = join(repo, 'plugin/.env')
  writeFileSync(envFile, readFileSync(envFile, 'utf8') + 'KROT_CODEX_SERVICE_NAME=krotov-test.service\n', { mode: 0o600 })
  const result = command(repo, { ...env, SETUP_UNIT: 'krotov-test.service' }, 'bash', './rollback.sh', '--to', old)
  expect(result.code, result.text).toBe(0)
  expect(git('rev-parse', 'HEAD')).toBe(old)
  const log = readFileSync(calls, 'utf8').split('\n').filter(line => line.startsWith('systemctl '))
  const show = log.filter(line => line.includes('show --property=WorkingDirectory'))
  const stop = log.filter(line => line.includes(' stop '))
  const start = log.filter(line => line.includes(' start '))
  expect(show).toEqual(['systemctl --user show --property=WorkingDirectory --value krotov-test.service'])
  expect(stop).toEqual(['systemctl --user stop krotov-test.service'])
  expect(start).toEqual(['systemctl --user start krotov-test.service'])
  expect(log.every(line => line.endsWith(' krotov-test.service'))).toBe(true)
  expect(existsSync(env.SETUP_ACTIVE)).toBe(true)
})

for (const [name, inbox] of [
  ['an active turn', { ...drained, active: { messages: [], outcome: { stage: 'running' } } }],
  ['a follow-up', { ...drained, followUp: [{ message_id: 7 }] }],
  ['a queued message', { ...drained, ready: [[{ message_id: 8 }]] }],
  ['an album', { ...drained, albums: { a: [{ message_id: 9 }] } }],
  ['an old side job', { ...drained, sides: { '10': { messages: [] } } }],
] as const) {
  test(`R3-A6: rollback refuses a copy whose inbox still holds ${name}, before stopping anything`, () => {
    const { repo, env, git, head, calls } = fixture(inbox)
    const result = command(repo, env, 'bash', './rollback.sh', '--to', 'v063-deploy')
    expect(result.code).not.toBe(0)
    expect(result.text).toContain('В очереди моста ещё есть работа')
    expect(git('rev-parse', 'HEAD')).toBe(head)
    expect(readFileSync(calls, 'utf8')).not.toContain(' stop ')
    expect(existsSync(env.SETUP_ACTIVE)).toBe(true)
  })
}

test('R3-A6: work that arrives while the service stops cancels the rollback and the service starts again', () => {
  const { repo, env, git, head, state } = fixture(drained)
  const busy = join(state, 'busy.json')
  writeFileSync(busy, JSON.stringify({ ...drained, ready: [[{ message_id: 11 }]] }))
  const result = command(repo, { ...env, SETUP_FILL_ON_STOP: busy }, 'bash', './rollback.sh', '--to', 'v063-deploy')
  expect(result.code).not.toBe(0)
  expect(result.text).toContain('Запускаю службу на прежней версии')
  expect(git('rev-parse', 'HEAD')).toBe(head)
  expect(existsSync(env.SETUP_ACTIVE)).toBe(true)
})

test('R3-A6: update.sh never moves a copy back and says so; on a rollback branch it names the way forward', () => {
  const { repo, env, old } = fixture(drained)
  expect(command(repo, env, 'bash', './rollback.sh', '--to', old).code).toBe(0)
  const result = command(repo, env, 'bash', './update.sh')
  expect(result.code).not.toBe(0)
  expect(result.text).toContain('ветке отката')
  expect(result.text).toContain('git switch feature/single-session')
})

test('R3-A6 review: a failure after the stop (the backup) never leaves the service down or the copy moved', () => {
  const { root, repo, env, git, head } = fixture(drained)
  writeFileSync(join(root, 'bin', 'tar'), '#!/usr/bin/env bash\nexit 2\n', { mode: 0o700 })
  const result = command(repo, env, 'bash', './rollback.sh', '--to', 'v063-deploy')
  expect(result.code).not.toBe(0)
  expect(git('rev-parse', 'HEAD')).toBe(head)
  expect(existsSync(env.SETUP_ACTIVE)).toBe(true)
})

test('R3-A6: rollback dry-run changes nothing', () => {
  const { repo, env, git, head, old, calls } = fixture(drained)
  const result = command(repo, env, 'bash', './rollback.sh', '--to', old, '--dry-run')
  expect(result.code, result.text).toBe(0)
  expect(git('rev-parse', 'HEAD')).toBe(head)
  expect(existsSync(calls)).toBe(false)
})

test('opus B3: rollback switches the old build\'s self-update off, so /update or the timer cannot fast-forward it back', () => {
  const { root, repo, env, git, old } = fixture(drained)
  const envFile = join(repo, 'plugin/.env')
  const original = readFileSync(envFile, 'utf8') + 'KROT_UPDATE_BRANCH=feature/single-session\nKROT_AUTO_UPDATE=1\n'
  writeFileSync(envFile, original, { mode: 0o600 })
  const result = command(repo, env, 'bash', './rollback.sh', '--to', old)
  expect(result.code, result.text).toBe(0)
  expect(git('rev-parse', 'HEAD')).toBe(old)
  expect(result.text).not.toContain('never-printed')
  expect(result.text).toContain('KROT_AUTO_UPDATE=0')
  const active = readFileSync(envFile, 'utf8').split('\n').filter(line => line && !line.startsWith('#'))
  // No branch to fetch from (the rollback branch has no upstream), automatic update off; the rest is kept.
  expect(active.filter(line => line.startsWith('KROT_UPDATE_BRANCH='))).toEqual([])
  expect(active.filter(line => line.startsWith('KROT_AUTO_UPDATE='))).toEqual(['KROT_AUTO_UPDATE=0'])
  expect(active).toContain('TELEGRAM_BOT_TOKEN=never-printed')
  expect(command(root, env, 'stat', '-c', '%a', envFile).text.trim()).toBe('600')
  // The previous file is kept beside the state archive (outside the checkout), private, for the way forward.
  const saved = readdirSync(join(root, 'state')).filter(name => name.startsWith('tyrande.before-rollback-') && name.endsWith('.env'))
  expect(saved).toHaveLength(1)
  expect(readFileSync(join(root, 'state', saved[0]!), 'utf8')).toBe(original)
  expect(command(root, env, 'stat', '-c', '%a', join(root, 'state', saved[0]!)).text.trim()).toBe('600')
})

test('opus B3: a rollback that fails after the switch puts plugin/.env back as it was', () => {
  const { root, repo, env, git, head, old } = fixture(drained)
  const envFile = join(repo, 'plugin/.env')
  const original = readFileSync(envFile, 'utf8') + 'KROT_UPDATE_BRANCH=feature/single-session\nKROT_AUTO_UPDATE=1\n'
  writeFileSync(envFile, original, { mode: 0o600 })
  // The old build's dependencies cannot be installed: the rollback is undone.
  writeFileSync(join(root, 'bin', 'bun'), `#!/usr/bin/env bash
if [[ "$1" == --no-env-file && "$2" == -e ]]; then exec "$SETUP_REAL_BUN" "$@"; fi
[[ "$*" != *install* || -e "$SETUP_REPO/../rolled-forward" ]] || { : > "$SETUP_REPO/../rolled-forward"; exit 1; }
exit 0
`, { mode: 0o700 })
  const result = command(repo, env, 'bash', './rollback.sh', '--to', old)
  expect(result.code).not.toBe(0)
  expect(git('rev-parse', 'HEAD')).toBe(head)
  expect(readFileSync(envFile, 'utf8')).toBe(original)
  expect(existsSync(env.SETUP_ACTIVE)).toBe(true)
})

test('opus B3 review: a failed copy of plugin/.env never overwrites the intact file', () => {
  const { root, repo, env, git, head, old } = fixture(drained)
  const envFile = join(repo, 'plugin/.env')
  const original = readFileSync(envFile, 'utf8') + 'KROT_AUTO_UPDATE=1\n'
  writeFileSync(envFile, original, { mode: 0o600 })
  // The backup copy dies half way (a full disk): it leaves a truncated file behind and fails.
  writeFileSync(join(root, 'bin', 'cp'), `#!/usr/bin/env bash
if [[ "\${@: -1}" == *.env ]]; then printf 'TELEGRAM_STATE' > "\${@: -1}"; exit 1; fi
exec /bin/cp "$@"
`, { mode: 0o700 })
  const result = command(repo, env, 'bash', './rollback.sh', '--to', old)
  expect(result.code).not.toBe(0)
  expect(git('rev-parse', 'HEAD')).toBe(head)
  expect(readFileSync(envFile, 'utf8')).toBe(original)
  expect(existsSync(env.SETUP_ACTIVE)).toBe(true)
})
