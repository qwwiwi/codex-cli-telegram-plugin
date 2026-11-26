import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { runCommand, SelfUpdate, type Runner } from '../../src/codex/self-update.js'

const temporary: string[] = []
afterEach(() => { for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  return result.stdout.toString().trim()
}

function commit(cwd: string, file: string, text: string, message: string): string {
  writeFileSync(join(cwd, file), text)
  git(cwd, 'add', '.')
  git(cwd, 'commit', '-q', '-m', message)
  return git(cwd, 'rev-parse', 'HEAD')
}

/** An origin with one commit, a clone that tracks it, and a second checkout that publishes new commits. */
function repos() {
  const root = mkdtempSync(join(tmpdir(), 'krot-update-'))
  temporary.push(root)
  const origin = join(root, 'origin.git')
  git(root, 'init', '-q', '--bare', '-b', 'main', origin)
  const author = join(root, 'author')
  git(root, 'clone', '-q', origin, author)
  git(author, 'checkout', '-q', '-b', 'main')
  const base = commit(author, 'a.txt', '1\n', 'First version')
  git(author, 'push', '-q', 'origin', 'main')
  const repo = join(root, 'bridge')
  git(root, 'clone', '-q', origin, repo)
  return { root, origin, author, repo, base }
}

/** Real git; bun install and tsc are recorded and answer with the given exit codes. */
function runner(codes: { install?: number[]; tsc?: number } = {}) {
  const calls: string[] = []
  const installs = [...(codes.install ?? [])]
  const run: Runner = async (command, args, options) => {
    if (command === 'bun-bin') {
      const line = args.join(' ')
      calls.push('bun ' + line)
      if (args[0] === 'install') return { code: installs.shift() ?? 0, stdout: '', stderr: 'install failed' }
      return { code: codes.tsc ?? 0, stdout: 'src/x.ts(1,1): error TS2322', stderr: '' }
    }
    if (command === 'git' && ['merge', 'reset'].includes(args[0]!)) calls.push('git ' + args.join(' '))
    return runCommand(command, args, options)
  }
  return { run, calls }
}

function updater(repo: string, run: Runner, extra: Partial<ConstructorParameters<typeof SelfUpdate>[0]> = {}) {
  return new SelfUpdate({ repo, run, bun: 'bun-bin', guardInstalled: async () => true, now: () => 5000, ...extra })
}

test('[S9] /update lists the new commits, fast-forwards, installs, type-checks and leaves a trial record', async () => {
  const { author, repo, base } = repos()
  commit(author, 'b.txt', '2\n', 'Second version')
  const target = commit(author, 'c.txt', '3\n', 'Third version')
  git(author, 'push', '-q', 'origin', 'main')
  const { run, calls } = runner()
  const update = updater(repo, run)
  const plan = await update.check()
  expect(plan).toMatchObject({ kind: 'plan', from: base, to: target, total: 2 })
  if (plan.kind !== 'plan') throw new Error('no plan')
  expect(plan.commits.map(line => line.slice(8))).toEqual(['Third version', 'Second version'])
  const result = await update.apply(plan)
  expect(result).toEqual({ ok: true, from: base, to: target })
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(target)
  expect(calls).toEqual(['git merge --ff-only ' + target, 'bun install --frozen-lockfile',
    'bun node_modules/typescript/bin/tsc --noEmit -p .'])
  const pending = readFileSync(join(repo, '.git', 'krotov-update-pending'), 'utf8')
  expect(pending).toBe(`v=1\nphase=trial\nfrom=${base}\nto=${target}\nboots=0\nat=5000\n`)
})

test('[S9] the configured branch KROT_UPDATE_BRANCH is fetched instead of the upstream', async () => {
  const { author, repo, base } = repos()
  git(author, 'checkout', '-q', '-b', 'beta')
  const beta = commit(author, 'beta.txt', 'b\n', 'Beta change')
  git(author, 'push', '-q', 'origin', 'beta')
  const plan = await updater(repo, runner().run, { branch: 'beta' }).check()
  expect(plan).toMatchObject({ kind: 'plan', from: base, to: beta, total: 1 })
})

test('[S9] /update refuses a dirty tree and names the files, touching nothing', async () => {
  const { author, repo, base } = repos()
  commit(author, 'b.txt', '2\n', 'Second version')
  git(author, 'push', '-q', 'origin', 'main')
  writeFileSync(join(repo, 'a.txt'), 'local edit\n')
  writeFileSync(join(repo, 'new.txt'), 'x\n')
  const { run, calls } = runner()
  const plan = await updater(repo, run).check()
  expect(plan.kind).toBe('refused')
  if (plan.kind !== 'refused') throw new Error('not refused')
  expect(plan.reason).toBe('dirty')
  expect(plan.text).toContain('a.txt')
  expect(plan.text).toContain('new.txt')
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(base)
  expect(calls).toEqual([])
})

test('[S9] an up-to-date copy and a diverged copy are reported without changes', async () => {
  const { author, repo } = repos()
  expect((await updater(repo, runner().run).check()).kind).toBe('current')
  commit(author, 'b.txt', '2\n', 'Upstream change')
  git(author, 'push', '-q', 'origin', 'main')
  commit(repo, 'local.txt', 'l\n', 'Local change')
  const plan = await updater(repo, runner().run).check()
  expect(plan).toMatchObject({ kind: 'refused', reason: 'diverged' })
})

test('[S9] /update refuses when the unit has no boot guard, since a broken version could not be rolled back', async () => {
  const { author, repo } = repos()
  commit(author, 'b.txt', '2\n', 'Second version')
  git(author, 'push', '-q', 'origin', 'main')
  const plan = await updater(repo, runner().run, { guardInstalled: async () => false }).check()
  expect(plan).toMatchObject({ kind: 'refused', reason: 'no-guard' })
})

test('[S9] a failed type check rolls the copy back to the recorded commit and reinstalls its dependencies', async () => {
  const { author, repo, base } = repos()
  const target = commit(author, 'b.txt', '2\n', 'Broken version')
  git(author, 'push', '-q', 'origin', 'main')
  const { run, calls } = runner({ tsc: 2 })
  const update = updater(repo, run)
  const plan = await update.check()
  if (plan.kind !== 'plan') throw new Error('no plan')
  const result = await update.apply(plan)
  expect(result).toMatchObject({ ok: false, stage: 'tsc', restored: true })
  if (result.ok) throw new Error('applied')
  expect(result.detail).toContain('TS2322')
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(base)
  expect(calls).toEqual(['git merge --ff-only ' + target, 'bun install --frozen-lockfile',
    'bun node_modules/typescript/bin/tsc --noEmit -p .', 'git reset --keep ' + base, 'bun install --frozen-lockfile'])
  expect(existsSync(join(repo, '.git', 'krotov-update-pending'))).toBe(false)
})

test('[S9] the trial boot reaching the health mark completes the update; /update rollback then restores the old commit', async () => {
  const { author, repo, base } = repos()
  const target = commit(author, 'b.txt', '2\n', 'Second version')
  git(author, 'push', '-q', 'origin', 'main')
  const { run, calls } = runner()
  const update = updater(repo, run)
  const plan = await update.check()
  if (plan.kind !== 'plan') throw new Error('no plan')
  await update.apply(plan)
  // The next process: the trial boot of the new commit.
  const next = updater(repo, run)
  expect(await next.bootReport(target)).toEqual({ kind: 'trial', from: base, to: target })
  expect(await next.markHealthy(target)).toEqual({ from: base, to: target })
  expect(existsSync(join(repo, '.git', 'krotov-update-pending'))).toBe(false)
  expect(await next.markHealthy(target)).toBeUndefined()
  calls.length = 0
  const rollback = await next.rollback()
  expect(rollback).toEqual({ ok: true, from: target, to: base })
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(base)
  expect(calls).toEqual(['git reset --keep ' + base, 'bun install --frozen-lockfile'])
  // Nothing left to roll back.
  expect(await next.rollback()).toMatchObject({ ok: false, reason: 'nothing' })
})

test('[S9] a boot after an automatic rollback reports it once', async () => {
  const { repo, base } = repos()
  const target = 'f'.repeat(40)
  writeFileSync(join(repo, '.git', 'krotov-update-pending'), `v=1\nphase=rolled_back\nfrom=${base}\nto=${target}\nboots=1\nat=1\n`)
  const update = updater(repo, runner().run)
  expect(await update.bootReport(base)).toEqual({ kind: 'rolled_back', from: base, to: target })
  expect(await update.bootReport(base)).toBeUndefined()
})

test('[S9] commands run by /update never see the bridge secrets', async () => {
  const saved = process.env.TELEGRAM_BOT_TOKEN
  process.env.TELEGRAM_BOT_TOKEN = '123:secret-token'
  try {
    const result = await runCommand('/usr/bin/env', [], { cwd: tmpdir() })
    expect(result.code).toBe(0)
    expect(result.stdout).not.toContain('secret-token')
    expect(result.stdout).toContain('PATH=')
  } finally {
    if (saved === undefined) delete process.env.TELEGRAM_BOT_TOKEN
    else process.env.TELEGRAM_BOT_TOKEN = saved
  }
})

test('[S9] a trial record left behind after HEAD was moved by hand does not block /update', async () => {
  const { author, repo, base } = repos()
  const target = commit(author, 'b.txt', '2\n', 'Second version')
  git(author, 'push', '-q', 'origin', 'main')
  writeFileSync(join(repo, '.git', 'krotov-update-pending'), `v=1\nphase=trial\nfrom=${'c'.repeat(40)}\nto=${'d'.repeat(40)}\nboots=1\nat=1\n`)
  const plan = await updater(repo, runner().run).check()
  expect(plan).toMatchObject({ kind: 'plan', from: base, to: target })
  expect(existsSync(join(repo, '.git', 'krotov-update-pending'))).toBe(false)
})
