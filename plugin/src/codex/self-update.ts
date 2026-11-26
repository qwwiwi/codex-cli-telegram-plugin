// Self-update from Telegram (docs/design/self-update-spec.md, S9): /update, /update check, /update rollback.
//
// The bridge updates its own checkout in-process: fetch, fast-forward only, `bun install
// --frozen-lockfile`, a type check, then exit 75 so systemd starts the new version. Every step
// before the exit runs as a child of the bridge and finishes before the bridge exits, and the
// bridge never calls `systemctl restart` on its own unit, so nothing has to survive the unit's
// cgroup being stopped. That is why there is no `systemd-run --scope` escape here (Hermes needs
// one because its updater outlives the gateway it restarts).
//
// The trial boot of the new commit must reach the health mark. The record of the trial lives in
// the git directory (<git-dir>/krotov-update-pending, key=value lines) so the bash boot guard
// (plugin/scripts/boot-guard.sh, ExecStartPre of the unit) can read it without running any of the
// new TypeScript: a version that crashes at import time is still rolled back on the next start.
import { execFile } from 'node:child_process'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { codexEnvironment } from './environment.js'

export interface RunResult { code: number; stdout: string; stderr: string }
export type Runner = (command: string, args: readonly string[], options: { cwd: string; timeoutMs?: number }) => Promise<RunResult>

/**
 * Runs a command without a shell; a missing binary or a timeout is a non-zero code, never a throw.
 * The child gets only the allowlisted environment Codex gets: dependency install scripts never see the bot token.
 */
export const runCommand: Runner = (command, args, { cwd, timeoutMs = 300_000 }) => new Promise(resolve => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => codexEnvironment.test(name)))
  execFile(command, [...args], { cwd, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, env },
    (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0
      resolve({ code, stdout: String(stdout), stderr: String(stderr) || (error && code !== 0 ? error.message : '') })
    })
})

export const PENDING_FILE = 'krotov-update-pending'
export const LAST_FILE = 'krotov-update-last'
const sha = /^[0-9a-f]{40}$/
const maxCommits = 20

export type UpdatePhase = 'applying' | 'trial' | 'rolled_back' | 'rollback_failed'
export interface PendingUpdate { phase: UpdatePhase; from: string; to: string; boots: number; at: number }

export type UpdateCheck =
  | { kind: 'plan'; from: string; to: string; commits: string[]; total: number }
  | { kind: 'current'; head: string }
  | { kind: 'refused'; reason: 'dirty' | 'branch' | 'fetch' | 'diverged' | 'no-guard' | 'pending' | 'busy'; text: string }

export type ApplyResult =
  | { ok: true; from: string; to: string }
  | { ok: false; stage: 'state' | 'merge' | 'install' | 'tsc'; detail: string; restored: boolean }

export type RollbackResult =
  | { ok: true; from: string; to: string }
  | { ok: false; reason: 'nothing' | 'dirty' | 'moved' | 'failed'; text: string }

export interface SelfUpdateOptions {
  /** The bridge checkout (the repository root). */
  repo: string
  run: Runner
  /** The bun binary that runs install and tsc (process.execPath in the bridge). */
  bun: string
  /** KROT_UPDATE_BRANCH: fetch this branch of the upstream remote instead of the upstream branch. */
  branch?: string
  /** True when the service unit runs plugin/scripts/boot-guard.sh before each start. */
  guardInstalled: () => Promise<boolean>
  now?: () => number
}

function tail(text: string, chars = 600): string {
  const clean = text.trim()
  return clean.length > chars ? '…' + clean.slice(-chars) : clean
}

export function parsePending(text: string): PendingUpdate | undefined {
  const fields = new Map(text.split('\n').map(line => line.split('=', 2) as [string, string]).filter(pair => pair.length === 2))
  const phase = fields.get('phase')
  const from = fields.get('from') ?? ''
  const to = fields.get('to') ?? ''
  const boots = Number(fields.get('boots'))
  const at = Number(fields.get('at'))
  if (fields.get('v') !== '1' || !sha.test(from) || !sha.test(to) || !Number.isInteger(boots) || !Number.isFinite(at)) return
  if (phase !== 'applying' && phase !== 'trial' && phase !== 'rolled_back' && phase !== 'rollback_failed') return
  return { phase, from, to, boots, at }
}

function formatPending(pending: PendingUpdate): string {
  return `v=1\nphase=${pending.phase}\nfrom=${pending.from}\nto=${pending.to}\nboots=${pending.boots}\nat=${pending.at}\n`
}

export class SelfUpdate {
  private readonly plugin: string
  private readonly now: () => number
  private busy = false
  private gitDir: string | undefined

  constructor(private readonly options: SelfUpdateOptions) {
    this.plugin = join(options.repo, 'plugin')
    this.now = options.now ?? Date.now
  }

  private git(...args: string[]): Promise<RunResult> {
    return this.options.run('git', args, { cwd: this.options.repo, timeoutMs: 120_000 })
  }

  private async gitText(...args: string[]): Promise<string | undefined> {
    const result = await this.git(...args)
    return result.code === 0 ? result.stdout.trim() : undefined
  }

  private async statePath(name: string): Promise<string> {
    if (!this.gitDir) {
      const dir = await this.gitText('rev-parse', '--path-format=absolute', '--git-dir')
      if (!dir) throw new Error('The bridge checkout is not a git repository')
      this.gitDir = dir
    }
    return join(this.gitDir, name)
  }

  private async readRecord(name: string): Promise<PendingUpdate | undefined> {
    try {
      return parsePending(readFileSync(await this.statePath(name), 'utf8'))
    } catch {
      return undefined
    }
  }

  private async writeRecord(name: string, record: PendingUpdate): Promise<void> {
    const path = await this.statePath(name)
    writeFileSync(path + '.tmp', formatPending(record), { mode: 0o600 })
    renameSync(path + '.tmp', path)
  }

  private async removeRecord(name: string): Promise<void> {
    rmSync(await this.statePath(name), { force: true })
  }

  /** The current pending record (for /doctor and /status). */
  pending(): Promise<PendingUpdate | undefined> {
    return this.readRecord(PENDING_FILE)
  }

  private async dirtyFiles(): Promise<string[] | undefined> {
    const status = await this.git('status', '--porcelain', '--untracked-files=all')
    if (status.code !== 0) return undefined
    return status.stdout.split('\n').map(line => line.slice(3).trim()).filter(Boolean)
  }

  private dirtyText(files: readonly string[]): string {
    return 'Не обновляюсь: в копии моста есть несохранённые изменения, обновление их бы затронуло. ' +
      'Сохрани или убери их на сервере (git status), потом повтори /update.\n\nФайлы:\n' +
      files.slice(0, 10).map(file => '• ' + file).join('\n') + (files.length > 10 ? `\n… и ещё ${files.length - 10}` : '')
  }

  /** Fetches the configured branch and lists what /update would apply. Changes nothing in the tree. */
  async check(): Promise<UpdateCheck> {
    if (this.busy) return { kind: 'refused', reason: 'busy', text: 'Обновление уже идёт.' }
    const files = await this.dirtyFiles()
    if (!files) return { kind: 'refused', reason: 'branch', text: 'Не удалось прочитать git status копии моста.' }
    if (files.length > 0) return { kind: 'refused', reason: 'dirty', text: this.dirtyText(files) }
    const pending = await this.readRecord(PENDING_FILE)
    if (pending?.phase === 'trial' || pending?.phase === 'applying') {
      // HEAD moved by hand since that update: the record no longer describes this checkout.
      const head = await this.gitText('rev-parse', 'HEAD')
      if (head === pending.to || head === pending.from) {
        return { kind: 'refused', reason: 'pending', text: 'Предыдущее обновление ещё проверяется. Подожди пару минут.' }
      }
      await this.removeRecord(PENDING_FILE)
    }
    const branch = await this.gitText('symbolic-ref', '--quiet', '--short', 'HEAD')
    if (!branch) return { kind: 'refused', reason: 'branch', text: 'Копия моста не на ветке (detached HEAD). Переключи её на ветку на сервере.' }
    const remote = await this.gitText('config', '--get', `branch.${branch}.remote`) ?? (this.options.branch ? 'origin' : undefined)
    const merge = this.options.branch ? 'refs/heads/' + this.options.branch : await this.gitText('config', '--get', `branch.${branch}.merge`)
    if (!remote || remote === '.' || remote.startsWith('-') || !merge) {
      return { kind: 'refused', reason: 'branch', text: 'У ветки ' + branch + ' не настроен upstream, неоткуда брать обновления. Можно задать ветку в KROT_UPDATE_BRANCH.' }
    }
    const fetched = await this.git('fetch', '--quiet', '--', remote, merge)
    if (fetched.code !== 0) {
      return { kind: 'refused', reason: 'fetch', text: 'Не удалось получить обновления с ' + remote + ': ' + tail(fetched.stderr, 300) }
    }
    const from = await this.gitText('rev-parse', '--verify', 'HEAD^{commit}')
    const to = await this.gitText('rev-parse', '--verify', 'FETCH_HEAD^{commit}')
    if (!from || !to) return { kind: 'refused', reason: 'fetch', text: 'Не удалось определить версии до и после обновления.' }
    if (from === to) return { kind: 'current', head: from }
    if ((await this.git('merge-base', '--is-ancestor', from, to)).code !== 0) {
      return { kind: 'refused', reason: 'diverged', text: 'Копия моста разошлась с веткой обновлений (есть свои коммиты). Обновление только fast-forward, разреши расхождение вручную на сервере.' }
    }
    if (!await this.options.guardInstalled()) {
      return { kind: 'refused', reason: 'no-guard', text: 'Не обновляюсь: в службе нет проверки запуска (boot-guard.sh), без неё неудачную версию нельзя откатить автоматически. ' +
        'Обнови копию на сервере командой ./update.sh и переустанови службу через ./install.sh, затем /update заработает из чата.' }
    }
    const total = Number(await this.gitText('rev-list', '--count', `${from}..${to}`) ?? 0)
    const log = await this.gitText('log', '--no-decorate', '--format=%h %s', '-n', String(maxCommits), `${from}..${to}`) ?? ''
    return { kind: 'plan', from, to, total, commits: log.split('\n').filter(Boolean) }
  }

  private async restore(from: string): Promise<boolean> {
    const reset = await this.git('reset', '--keep', from)
    const install = reset.code === 0 ? await this.install() : reset
    return reset.code === 0 && install.code === 0
  }

  private install(): Promise<RunResult> {
    return this.options.run(this.options.bun, ['install', '--frozen-lockfile'], { cwd: this.plugin, timeoutMs: 600_000 })
  }

  /**
   * Applies a plan from check(). On success the caller records the restart intent and exits 75;
   * the trial record makes the next boot prove the new version. On failure the copy is back on `from`.
   */
  async apply(plan: Extract<UpdateCheck, { kind: 'plan' }>): Promise<ApplyResult> {
    if (this.busy) return { ok: false, stage: 'state', detail: 'Обновление уже идёт.', restored: true }
    this.busy = true
    try {
      const files = await this.dirtyFiles()
      if (!files || files.length > 0 || await this.gitText('rev-parse', 'HEAD') !== plan.from) {
        return { ok: false, stage: 'state', detail: 'Копия моста изменилась после проверки. Повтори /update.', restored: true }
      }
      const record: PendingUpdate = { phase: 'applying', from: plan.from, to: plan.to, boots: 0, at: this.now() }
      await this.writeRecord(PENDING_FILE, record)
      const merge = await this.git('merge', '--ff-only', plan.to)
      if (merge.code !== 0) {
        await this.removeRecord(PENDING_FILE)
        return { ok: false, stage: 'merge', detail: tail(merge.stderr), restored: await this.gitText('rev-parse', 'HEAD') === plan.from }
      }
      const install = await this.install()
      const tsc = install.code === 0
        ? await this.options.run(this.options.bun, ['node_modules/typescript/bin/tsc', '--noEmit', '-p', '.'], { cwd: this.plugin, timeoutMs: 600_000 })
        : undefined
      if (install.code !== 0 || (tsc && tsc.code !== 0)) {
        const restored = await this.restore(plan.from)
        if (restored) await this.removeRecord(PENDING_FILE)
        else await this.writeRecord(PENDING_FILE, { ...record, phase: 'rollback_failed' })
        const failed = tsc ?? install
        return { ok: false, stage: tsc ? 'tsc' : 'install', detail: tail(failed.stdout + '\n' + failed.stderr), restored }
      }
      await this.writeRecord(PENDING_FILE, { ...record, phase: 'trial' })
      return { ok: true, from: plan.from, to: plan.to }
    } finally {
      this.busy = false
    }
  }

  /** What the previous update left for this boot to report; a finished rollback is reported once. */
  async bootReport(commit: string): Promise<{ kind: 'trial' | 'rolled_back' | 'rollback_failed'; from: string; to: string } | undefined> {
    const pending = await this.readRecord(PENDING_FILE)
    if (!pending) return
    if (pending.phase === 'trial') return pending.to === commit ? { kind: 'trial', from: pending.from, to: pending.to } : undefined
    if (pending.phase === 'rolled_back' || pending.phase === 'rollback_failed') {
      await this.removeRecord(PENDING_FILE)
      return { kind: pending.phase, from: pending.from, to: pending.to }
    }
    return undefined
  }

  /** Called at the health mark: a trial of this commit becomes the last good update. */
  async markHealthy(commit: string): Promise<{ from: string; to: string } | undefined> {
    const pending = await this.readRecord(PENDING_FILE)
    if (pending?.phase !== 'trial' || pending.to !== commit) return
    await this.writeRecord(LAST_FILE, { ...pending, at: this.now() })
    await this.removeRecord(PENDING_FILE)
    return { from: pending.from, to: pending.to }
  }

  /** /update rollback: returns the copy to the commit before the last update. The caller exits 75. */
  async rollback(): Promise<RollbackResult> {
    if (this.busy) return { ok: false, reason: 'failed', text: 'Обновление уже идёт.' }
    this.busy = true
    try {
      const last = await this.readRecord(LAST_FILE)
      if (!last) return { ok: false, reason: 'nothing', text: 'Нечего откатывать: после последнего /update не сохранилось записи о предыдущей версии.' }
      const files = await this.dirtyFiles()
      if (!files || files.length > 0) return { ok: false, reason: 'dirty', text: this.dirtyText(files ?? []) }
      const head = await this.gitText('rev-parse', 'HEAD')
      if (head !== last.to) {
        return { ok: false, reason: 'moved', text: 'Не откатываю: текущая версия ' + (head ?? '?').slice(0, 12) +
          ' не та, что поставил последний /update (' + last.to.slice(0, 12) + '). Откати вручную на сервере.' }
      }
      if (!await this.restore(last.from)) {
        return { ok: false, reason: 'failed', text: 'Откат не завершился. Проверь на сервере git status и зависимости (bun install).' }
      }
      await this.removeRecord(LAST_FILE)
      return { ok: true, from: last.to, to: last.from }
    } finally {
      this.busy = false
    }
  }
}
