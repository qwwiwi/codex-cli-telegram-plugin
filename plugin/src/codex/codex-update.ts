// /update codex: updates the Codex CLI the bridge runs as its App Server.
//
// Installed vs latest (`codex --version`, `npm view @openai/codex version`), the changelog of
// the versions in between (the OpenAI docs changelog, then the GitHub release notes, then a
// link), then `npm install -g --prefix <user prefix> @openai/codex@<latest>`. The new binary
// must pass an App Server handshake and answer model/list; otherwise the previous version is
// installed again. The caller then restarts the bridge (exit 75): the bridge's App Server is a
// child that cannot be swapped under a running session, and model/list is read live on every
// /cc → Модель, so the new models show as soon as the bridge is back.
// Network access goes through the injected fetchText, so tests never touch the network.
import { existsSync, realpathSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'

import type { Runner } from './self-update.js'

export const CHANGELOG_URL = 'https://developers.openai.com/codex/changelog.md'
export const RELEASES_URL = 'https://api.github.com/repos/openai/codex/releases?per_page=30'
const CHANGELOG_PAGE = 'https://developers.openai.com/codex/changelog'
const PACKAGE = '@openai/codex'
const versionPattern = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/
const maxSection = 700
const maxChangelog = 2500

/** Semver order; a prerelease sorts before its release. */
export function compareVersions(a: string, b: string): number {
  const left = versionPattern.exec(a)
  const right = versionPattern.exec(b)
  if (!left || !right) return a.localeCompare(b)
  for (let i = 1; i <= 3; i++) {
    const diff = Number(left[i]) - Number(right[i])
    if (diff !== 0) return diff
  }
  if (left[4] === right[4]) return 0
  if (left[4] === undefined) return 1
  if (right[4] === undefined) return -1
  return left[4].localeCompare(right[4], 'en', { numeric: true })
}

function versionOf(text: string): string | undefined {
  return versionPattern.exec(text)?.[0]
}

function clip(text: string, chars: number): string {
  const clean = text.trim()
  return clean.length > chars ? clean.slice(0, chars - 1).trimEnd() + '…' : clean
}

function joinSections(sections: readonly { version: string; text: string }[]): string | undefined {
  if (sections.length === 0) return
  return clip(sections.map(section => clip(section.text, maxSection)).join('\n\n'), maxChangelog)
}

const inRange = (version: string, installed: string, latest: string) =>
  compareVersions(version, installed) > 0 && compareVersions(version, latest) <= 0

/**
 * The parts of a Markdown changelog for versions after `installed` up to `latest`. A section
 * starts at a heading; its version is the first one in the heading or in its first lines.
 */
export function changelogSince(markdown: string, installed: string, latest: string): string | undefined {
  const sections: { version: string; text: string }[] = []
  let current: string[] | undefined
  const flush = () => {
    if (!current) return
    const version = versionOf(current[0]!) ?? versionOf(current.slice(1).filter(line => line.trim()).slice(0, 3).join('\n'))
    if (version && inRange(version, installed, latest)) sections.push({ version, text: current.join('\n') })
  }
  for (const line of markdown.split('\n')) {
    if (/^#{1,6}\s/.test(line)) {
      flush()
      current = [line]
    } else current?.push(line)
  }
  flush()
  return joinSections(sections)
}

/** The GitHub release notes (JSON of the releases API) for the versions in range. */
export function releaseNotesSince(json: string, installed: string, latest: string): string | undefined {
  let releases: unknown
  try { releases = JSON.parse(json) } catch { return }
  if (!Array.isArray(releases)) return
  const sections = releases.flatMap(raw => {
    if (typeof raw !== 'object' || raw === null) return []
    const release = raw as Record<string, unknown>
    const version = versionOf(typeof release.tag_name === 'string' ? release.tag_name : '')
    if (!version || !inRange(version, installed, latest)) return []
    return [{ version, text: '## ' + version + '\n' + (typeof release.body === 'string' ? release.body : '') }]
  })
  return joinSections(sections)
}

export type CodexProbe = () => Promise<{ ok: true; models: string[] } | { ok: false; detail: string }>

export interface CodexUpdateOptions {
  run: Runner
  /** GET a URL as text; undefined when it fails. */
  fetchText: (url: string) => Promise<string | undefined>
  /** An App Server handshake plus model/list with the installed binary. */
  probe: CodexProbe
  home: string
  /** The codex binary the bridge runs (from PATH). */
  codexPath: () => string | undefined
}

export type CodexCheck =
  | { kind: 'newer'; installed: string; latest: string; changelog: string; prefix: string }
  | { kind: 'current'; installed: string; latest: string }
  | { kind: 'refused'; text: string }

export type CodexApply =
  | { ok: true; from: string; to: string; models: string[] }
  | { ok: false; stage: 'install' | 'version' | 'handshake'; detail: string; restored: boolean }

/** The npm prefix of an `npm install -g` of codex, when it lies inside the home directory. */
function userPrefix(path: string, home: string): string | undefined {
  const prefix = dirname(dirname(path))
  try {
    if (!realpathSync(prefix).startsWith(realpathSync(home) + sep)) return
  } catch {
    return
  }
  return existsSync(join(prefix, 'lib', 'node_modules', '@openai', 'codex')) ? prefix : undefined
}

export class CodexUpdate {
  private busy = false

  constructor(private readonly options: CodexUpdateOptions) {}

  private async installedVersion(codex: string): Promise<string | undefined> {
    const result = await this.options.run(codex, ['--version'], { cwd: this.options.home, timeoutMs: 30_000 })
    return result.code === 0 ? versionOf(result.stdout) : undefined
  }

  private async changelog(installed: string, latest: string): Promise<string> {
    const docs = await this.options.fetchText(CHANGELOG_URL).catch(() => undefined)
    const fromDocs = docs ? changelogSince(docs, installed, latest) : undefined
    if (fromDocs) return fromDocs
    const releases = await this.options.fetchText(RELEASES_URL).catch(() => undefined)
    const fromReleases = releases ? releaseNotesSince(releases, installed, latest) : undefined
    return fromReleases ?? 'Список изменений сейчас не загрузился. Он здесь: ' + CHANGELOG_PAGE
  }

  async check(): Promise<CodexCheck> {
    const codex = this.options.codexPath()
    if (!codex) return { kind: 'refused', text: 'Не нашёл команду codex в PATH службы.' }
    const prefix = userPrefix(codex, this.options.home)
    if (!prefix) {
      return { kind: 'refused', text: 'Codex установлен не через npm в домашний каталог (' + codex + '). ' +
        'Обновляю только такую установку, без sudo. Обнови Codex на сервере вручную: npm install -g @openai/codex@latest' }
    }
    const installed = await this.installedVersion(codex)
    if (!installed) return { kind: 'refused', text: 'Не удалось узнать установленную версию Codex (codex --version).' }
    const view = await this.options.run('npm', ['view', PACKAGE, 'version'], { cwd: this.options.home, timeoutMs: 60_000 })
    const latest = view.code === 0 ? versionOf(view.stdout) : undefined
    if (!latest) return { kind: 'refused', text: 'Не удалось узнать последнюю версию Codex (npm view @openai/codex version).' }
    if (compareVersions(latest, installed) <= 0) return { kind: 'current', installed, latest }
    return { kind: 'newer', installed, latest, prefix, changelog: await this.changelog(installed, latest) }
  }

  private install(prefix: string, version: string) {
    return this.options.run('npm', ['install', '-g', '--prefix', prefix, PACKAGE + '@' + version],
      { cwd: this.options.home, timeoutMs: 600_000 })
  }

  /** Installs `latest`; a failed install, version check or handshake puts `installed` back. */
  async apply(check: Extract<CodexCheck, { kind: 'newer' }>): Promise<CodexApply> {
    if (this.busy) return { ok: false, stage: 'install', detail: 'Обновление Codex уже идёт.', restored: true }
    this.busy = true
    try {
      const failure = async (stage: 'install' | 'version' | 'handshake', detail: string): Promise<CodexApply> => {
        const back = await this.install(check.prefix, check.installed)
        const restored = back.code === 0 && (await this.options.probe()).ok
        return { ok: false, stage, detail, restored }
      }
      const install = await this.install(check.prefix, check.latest)
      if (install.code !== 0) return failure('install', clip(install.stderr, 400))
      const codex = this.options.codexPath()
      const now = codex ? await this.installedVersion(codex) : undefined
      if (now !== check.latest) return failure('version', 'codex --version показывает ' + (now ?? 'ошибку'))
      const probe = await this.options.probe()
      if (!probe.ok) return failure('handshake', probe.detail)
      return { ok: true, from: check.installed, to: check.latest, models: probe.models }
    } finally {
      this.busy = false
    }
  }
}

/** A binary on a PATH, as a shell's `command -v` finds it. */
export function findOnPath(name: string, path: string | undefined): string | undefined {
  for (const dir of (path ?? '').split(':')) {
    if (!dir) continue
    const candidate = join(dir, name)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/** GET with a 10 s timeout and a generic client name; any failure is undefined. */
export async function fetchTextOrUndefined(url: string): Promise<string | undefined> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000), headers: { 'user-agent': 'krotov-bridge' } })
    return response.ok ? await response.text() : undefined
  } catch {
    return undefined
  }
}
