// Fact store of one scope (spec §5.2, §7.2, A1): one file per fact under `facts/`, the derived
// `INDEX.md`, and `state/manifest.json` with the hash of every file written through Brain.
//
// Only files that match the manifest count as facts: a file written around this store (the agent
// has shell access) is excluded from list, priority, get and INDEX.md, and reported by
// `integrity()` until the owner deals with it.
//
// Writes go through `writer(turn)`, bound to the turn that makes them: every write also appends
// to that turn's receipt under the same lock, so no fact revision is written without a receipt
// (see `auditFactWrites`). Write order under the lock: receipt → manifest → fact file → INDEX.md.
// A crash before the fact file leaves the old file flagged as `hash-mismatch` (reported, never
// shown); a crash after it leaves only a stale INDEX.md, which `reindex()` rebuilds.
// No write touches a stored snapshot (cache rule 1): HOT picks facts up at the next boundary.

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import {
  type Clock, compareIndexLines, type Fact, type FactId, FactIdSchema, type FactInput, FactInputSchema, type FactKind,
  type FactReader, type FactRemoveResult, type FactWriter, type FactWriteResult, formatIndexLine, type IndexLine,
  type IntegrityIssue, type JournalRef, type Manifest, ManifestSchema, type ReceiptWrite, type Scope, type TaskStatus,
} from '../contract.js'
import { appendReceiptLocked } from '../permit/receipts.js'
import { writeFileAtomic } from '../store/atomic.js'
import { type LockOptions, LockTimeoutError, withLock } from '../store/lock.js'
import { ensureScope, type ScopePaths, scopePaths } from '../store/paths.js'
import { findSecretText } from './secrets.js'
import { parseFact, serializeFact } from './format.js'

export interface FactStoreOptions {
  clock?: Clock
  lock?: LockOptions
  /** Test seam: runs after the fact file is replaced and before INDEX.md is written (a "kill"). */
  faults?: { afterManifest?: () => void; afterFactFile?: () => void }
}

/** The turn a write belongs to; its id must be one the bridge issued (or a live permit's). */
export interface TurnBinding {
  turnId: string
  journalRef?: JournalRef
}

interface Loaded {
  facts: Map<FactId, Fact>
  manifest: Manifest
  manifestOk: boolean
  issues: IntegrityIssue[]
}

const systemClock: Clock = { now: () => new Date() }

export const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

const byId = (a: Fact, b: Fact): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

/** Closed tasks are not active: they leave the index and HOT but stay readable through `get`. */
const isActive = (fact: Fact): boolean => fact.kind !== 'task' || fact.status === 'open'

const indexLine = (fact: Fact): IndexLine => ({ id: fact.id, kind: fact.kind, description: fact.description })

function renderIndex(facts: Iterable<Fact>): string {
  return [...facts].filter(isActive).map(indexLine).sort(compareIndexLines).map(line => `${formatIndexLine(line)}\n`).join('')
}

const failure = (error: 'conflict' | 'not-found' | 'secret' | 'invalid', message: string, current?: number) =>
  current === undefined ? { ok: false as const, error, message } : { ok: false as const, error, current, message }

export class FactStore implements FactReader {
  readonly paths: ScopePaths
  private readonly clock: Clock

  constructor(private readonly brainHome: string, readonly scope: Scope, private readonly options: FactStoreOptions = {}) {
    this.paths = scopePaths(brainHome, scope)
    this.clock = options.clock ?? systemClock
  }

  // ---------------------------------------------------------------- reading

  private readManifest(): { manifest: Manifest; ok: boolean } {
    if (!existsSync(this.paths.manifest)) return { manifest: { version: 1, facts: {} }, ok: true }
    try {
      const parsed = ManifestSchema.safeParse(JSON.parse(readFileSync(this.paths.manifest, 'utf8')))
      if (parsed.success) return { manifest: parsed.data, ok: true }
    } catch {
      // Reported below as an invalid manifest.
    }
    return { manifest: { version: 1, facts: {} }, ok: false }
  }

  private load(): Loaded {
    const { manifest, ok } = this.readManifest()
    const facts = new Map<FactId, Fact>()
    const issues: IntegrityIssue[] = []
    if (!ok) issues.push({ file: 'state/manifest.json', problem: 'invalid' })
    const names = existsSync(this.paths.factsDir) ? readdirSync(this.paths.factsDir).filter(n => n.endsWith('.md') && !n.startsWith('.')) : []
    const seen = new Set<string>()
    for (const name of names) {
      const file = `facts/${name}`
      const id = name.slice(0, -3)
      seen.add(id)
      let text: string
      try {
        text = readFileSync(join(this.paths.factsDir, name), 'utf8')
      } catch {
        issues.push({ file, problem: 'invalid' })
        continue
      }
      const fact = FactIdSchema.safeParse(id).success ? parseFact(text) : null
      const entry = manifest.facts[id]
      if (fact === null || fact.id !== id) issues.push({ file, problem: 'invalid' })
      else if (entry === undefined) issues.push({ file, problem: 'not-in-manifest' })
      else if (entry.sha256 !== sha256(text) || entry.revision !== fact.revision) issues.push({ file, problem: 'hash-mismatch' })
      else facts.set(id, fact)
    }
    for (const id of Object.keys(manifest.facts)) {
      if (!seen.has(id)) issues.push({ file: `facts/${id}.md`, problem: 'missing-file' })
    }
    issues.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.problem < b.problem ? -1 : 1))
    return { facts, manifest, manifestOk: ok, issues }
  }

  /**
   * `load()` for readers. A writer replaces the manifest before the fact file, so a reader that
   * lands in between sees a hash mismatch and would drop the fact (from HOT, for a whole session).
   * On a mismatch or a missing file the reader waits once for the scope lock and reads again; if
   * the lock cannot be had in time, the first view stands and `integrity()` reports it.
   */
  private async loadSettled(): Promise<Loaded> {
    const first = this.load()
    if (!first.issues.some(issue => issue.problem === 'hash-mismatch' || issue.problem === 'missing-file')) return first
    if (!existsSync(this.paths.lockDir)) return first
    try {
      return await withLock(this.paths.lockDir, async () => this.load(), this.options.lock ?? {})
    } catch (error) {
      if (error instanceof LockTimeoutError) return first
      throw error
    }
  }

  async get(id: FactId): Promise<Fact | null> {
    return (await this.loadSettled()).facts.get(id) ?? null
  }

  async list(kind?: FactKind): Promise<IndexLine[]> {
    return [...(await this.loadSettled()).facts.values()]
      .filter(fact => isActive(fact) && (kind === undefined || fact.kind === kind))
      .map(indexLine)
      .sort(compareIndexLines)
  }

  /** Active facts whose description or body contains `query`, case-insensitive, in index order. */
  async search(query: string): Promise<IndexLine[]> {
    const needle = query.toLocaleLowerCase()
    return [...(await this.loadSettled()).facts.values()]
      .filter(fact => isActive(fact) && `${fact.description}\n${fact.body}`.toLocaleLowerCase().includes(needle))
      .map(indexLine)
      .sort(compareIndexLines)
  }

  async priority(): Promise<Fact[]> {
    const facts = [...(await this.loadSettled()).facts.values()]
    return [
      ...facts.filter(fact => fact.kind === 'pinned').sort(byId),
      ...facts.filter(fact => fact.kind === 'task' && fact.status === 'open').sort(byId),
    ]
  }

  async indexText(): Promise<string> {
    return renderIndex((await this.loadSettled()).facts.values())
  }

  async manifest(): Promise<Manifest> {
    return this.readManifest().manifest
  }

  async integrity(): Promise<IntegrityIssue[]> {
    return (await this.loadSettled()).issues
  }

  /** Rebuilds INDEX.md from the facts that match the manifest. */
  async reindex(): Promise<{ lines: number }> {
    return this.locked(paths => {
      const text = renderIndex(this.load().facts.values())
      writeFileAtomic(paths.index, text)
      return { lines: text === '' ? 0 : text.split('\n').length - 1 }
    })
  }

  // ---------------------------------------------------------------- writing

  /** A writer whose every write is recorded in the receipt of `turn`. */
  writer(turn: TurnBinding): FactWriter {
    if (turn.turnId.length === 0) throw new Error('a fact writer needs a turn id')
    return {
      put: (input, expectedRevision) => this.write(turn, input, expectedRevision, 'put'),
      remove: (id, expectedRevision) => this.remove(turn, id, expectedRevision),
      done: (id, status, expectedRevision) => this.close(turn, id, status ?? 'done', expectedRevision),
    }
  }

  private async locked<T>(fn: (paths: ScopePaths) => T): Promise<T> {
    const paths = ensureScope(this.brainHome, this.scope)
    return withLock(paths.lockDir, async () => fn(paths), this.options.lock ?? {})
  }

  private receiptWrite(fact: Pick<Fact, 'id' | 'kind' | 'description'>, revision: number, action: ReceiptWrite['action']): ReceiptWrite {
    return { id: fact.id, kind: fact.kind, description: fact.description, revision, action, at: this.clock.now().toISOString() }
  }

  private async write(turn: TurnBinding, input: FactInput, expectedRevision: number | undefined, action: 'put' | 'done'): Promise<FactWriteResult> {
    const parsed = FactInputSchema.safeParse(input)
    if (!parsed.success) return failure('invalid', parsed.error.issues.map(issue => `${issue.path.join('.') || 'fact'}: ${issue.message}`).join('; '))
    const data = parsed.data
    if (data.owner_message_id !== undefined && /[\r\n]/.test(data.owner_message_id)) return failure('invalid', 'owner_message_id must be one line')
    // The id is a file name, an index line and a manifest key: a token-shaped id is a secret too.
    const secret = findSecretText([data.id, data.description, data.body, data.owner_message_id ?? ''])
    if (secret !== null) return failure('secret', `the fact contains a secret (${secret}); facts never store secrets`)

    return this.locked(paths => {
      const loaded = this.load()
      if (!loaded.manifestOk) throw new Error('state/manifest.json is unreadable; run `brain doctor` before writing')
      const current = loaded.manifest.facts[data.id]?.revision
      if (expectedRevision === undefined && current !== undefined) {
        return failure('conflict', `fact ${data.id} exists at revision ${current}; pass it as the expected revision to update`, current)
      }
      if (expectedRevision !== undefined && current === undefined) return failure('not-found', `fact ${data.id} does not exist`)
      if (expectedRevision !== undefined && current !== expectedRevision) {
        return failure('conflict', `fact ${data.id} is at revision ${current}, not ${expectedRevision}`, current)
      }
      const today = this.clock.now().toISOString().slice(0, 10)
      const revision = (current ?? 0) + 1
      const fact: Fact = { ...data, revision, created: loaded.facts.get(data.id)?.created ?? today, updated: today }
      const text = serializeFact(fact)

      appendReceiptLocked(paths, turn.turnId, turn.journalRef, this.receiptWrite(fact, revision, action))
      const manifest: Manifest = { version: 1, facts: { ...loaded.manifest.facts, [fact.id]: { revision, sha256: sha256(text) } } }
      writeFileAtomic(paths.manifest, `${JSON.stringify(ManifestSchema.parse(manifest))}\n`)
      this.options.faults?.afterManifest?.()
      writeFileAtomic(paths.fact(fact.id), text)
      this.options.faults?.afterFactFile?.()
      loaded.facts.set(fact.id, fact)
      writeFileAtomic(paths.index, renderIndex(loaded.facts.values()))
      return { ok: true as const, fact }
    })
  }

  private async remove(turn: TurnBinding, id: FactId, expectedRevision: number): Promise<FactRemoveResult> {
    if (!FactIdSchema.safeParse(id).success) return failure('invalid', `invalid fact id ${id}`)
    return this.locked(paths => {
      const loaded = this.load()
      if (!loaded.manifestOk) throw new Error('state/manifest.json is unreadable; run `brain doctor` before writing')
      const current = loaded.manifest.facts[id]?.revision
      if (current === undefined) return failure('not-found', `fact ${id} does not exist`)
      if (current !== expectedRevision) return failure('conflict', `fact ${id} is at revision ${current}, not ${expectedRevision}`, current)
      const path = paths.fact(id)
      const known = loaded.facts.get(id) ?? (existsSync(path) ? parseFact(readFileSync(path, 'utf8')) : null)
      const subject = known ?? { id, kind: 'user' as const, description: '(unreadable fact file)' }

      appendReceiptLocked(paths, turn.turnId, turn.journalRef, this.receiptWrite(subject, current, 'remove'))
      const facts = { ...loaded.manifest.facts }
      delete facts[id]
      writeFileAtomic(paths.manifest, `${JSON.stringify(ManifestSchema.parse({ version: 1, facts }))}\n`)
      rmSync(path, { force: true })
      loaded.facts.delete(id)
      writeFileAtomic(paths.index, renderIndex(loaded.facts.values()))
      return { ok: true as const, id, revision: current }
    })
  }

  private async close(turn: TurnBinding, id: FactId, status: Exclude<TaskStatus, 'open'>, expectedRevision: number | undefined): Promise<FactWriteResult> {
    const existing = await this.get(id)
    if (existing === null) return failure('not-found', `fact ${id} does not exist`)
    if (existing.kind !== 'task') return failure('invalid', `fact ${id} is a ${existing.kind}, not a task`)
    const { revision: _revision, created: _created, updated: _updated, ...input } = existing
    return this.write(turn, { ...input, status }, expectedRevision ?? existing.revision, 'done')
  }
}
