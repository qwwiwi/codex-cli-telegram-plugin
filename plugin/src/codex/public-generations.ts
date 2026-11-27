import { randomBytes } from 'node:crypto'
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync,
  type BigIntStats,
} from 'node:fs'
import { join, resolve } from 'node:path'

import {
  isPublicOwner, ownedPublicDirectory, preparePublicHome, PublicHomeError, PUBLIC_ROLES, samePublicObject, type PublicRole,
} from './public-home.js'
import { publishExclusive, type PublishFault } from './public-publish.js'
import { object } from './rpc.js'

export const GENERATION_ID = /^\d{12}-[a-f0-9]{16}$/u
// The legacy <codex-public>/<role> source in a retry list.
const LEGACY = 'legacy'

/** Where history is imported from: a published generation, or the legacy role folders (no id). */
export interface ImportSource {
  id: string | undefined
  path: string
  identity: BigIntStats
}

function entryAt(path: string): BigIntStats | undefined {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false })
}

function isPrivateFile(stat: BigIntStats | undefined): stat is BigIntStats {
  return stat !== undefined && stat.isFile() && isPublicOwner(stat) && stat.nlink === 1n
}

function errorCode(error: unknown): string | undefined {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') return error.code
  return undefined
}

function ensureDirectory(path: string): BigIntStats {
  try {
    mkdirSync(path, { mode: 0o700 })
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error
  }
  return ownedPublicDirectory(path)
}

// The import sources a published generation could not read; they are imported again next start.
function retryList(marker: string): string[] {
  try {
    const fd = openSync(marker, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      if (!isPrivateFile(fstatSync(fd, { bigint: true }))) return []
      const retry = object(JSON.parse(readFileSync(fd, 'utf8'))).retry
      return Array.isArray(retry) ? retry.filter((id): id is string => typeof id === 'string') : []
    } finally {
      closeSync(fd)
    }
  } catch {
    return []
  }
}

/** Open the store under the token lock. The state directory already exists. */
export function openPublicGenerations(homesRoot: string, before: BeforeStep = () => {}) {
  const root = resolve(homesRoot)
  before(root)
  const rootIdentity = ensureDirectory(root)
  const directory = join(root, 'generations')
  before(directory)
  ownedPublicDirectory(root, rootIdentity)
  const generationsIdentity = ensureDirectory(directory)
  const check = () => {
    ownedPublicDirectory(root, rootIdentity)
    ownedPublicDirectory(directory, generationsIdentity)
  }
  const ids = readdirSync(directory).filter(id => GENERATION_ID.test(id)).sort().reverse()
  const published = (id: string): BigIntStats | undefined => {
    check()
    const path = join(directory, id)
    const stat = entryAt(path)
    return stat?.isDirectory() && stat.dev === generationsIdentity.dev && isPublicOwner(stat) &&
      isPrivateFile(entryAt(join(path, 'complete.json'))) ? stat : undefined
  }
  const legacy: ImportSource = { id: undefined, path: root, identity: rootIdentity }
  const sources: ImportSource[] = []
  for (const id of ids) {
    const stat = published(id)
    if (!stat) continue
    sources.push({ id, path: join(directory, id), identity: stat })
    for (const retry of retryList(join(directory, id, 'complete.json'))) {
      if (retry === LEGACY) {
        sources.push(legacy)
        continue
      }
      const retried = GENERATION_ID.test(retry) && retry !== id ? published(retry) : undefined
      if (retried) sources.push({ id: retry, path: join(directory, retry), identity: retried })
    }
    break
  }
  if (sources.length === 0) sources.push(legacy)
  const importId = sources[0]?.id
  // Generation ids the collection before the build keeps: every import source.
  const keep = sources.flatMap(source => source.id === undefined ? [] : [source.id])
  const identities = [rootIdentity, generationsIdentity].map(stat => ({ dev: String(stat.dev), ino: String(stat.ino) }))
  return { root, directory, identities, importId, ids, check, sources, keep }
}

type GenerationStore = ReturnType<typeof openPublicGenerations>
type PrepareInput = Omit<Parameters<typeof preparePublicHome>[0], 'home' | 'beforeCreate' | 'checkParents'>
type BeforeStep = (path: string) => void

// A read error of eligible history (EACCES, EIO, EMFILE, ...) fails the import so its source is
// kept; a substituted link (ELOOP) or a changed object is unsafe and skipped.
function readFailed(error: unknown): boolean {
  const code = errorCode(error)
  return code !== undefined && code !== 'ELOOP'
}

// Copies sessions/** and bridge-thread.json into the new role home. Entries already present
// (imported from a newer source) are kept: a retried older source only fills what is missing.
function importHistory(input: {
  source: string; target: string; checkSourceParent: () => BigIntStats; checkTarget: () => void
  before: BeforeStep; warn: () => void; fail: () => void
}): void {
  const { source, target, checkSourceParent, checkTarget, before, warn, fail } = input
  const skip = (error: unknown) => {
    if (readFailed(error)) fail()
    else warn()
  }
  let role: BigIntStats
  try {
    const parent = checkSourceParent()
    if (!entryAt(source)) return
    role = ownedPublicDirectory(source)
    if (role.dev !== parent.dev) throw new Error('Source directory device changed')
  } catch (error) {
    skip(error)
    return
  }
  const checkSource = () => {
    checkSourceParent()
    ownedPublicDirectory(source, role)
  }

  function copy(path: string, dest: string, kind: 'any' | 'directory' | 'file',
    checkParent: () => void, checkDest: () => void): void {
    let stat: BigIntStats | undefined
    try {
      checkParent()
      stat = entryAt(path)
      if (!stat) {
        if (kind === 'any') warn()
        return
      }
    } catch (error) {
      skip(error)
      return
    }
    if (stat.isDirectory() && kind !== 'file' && isPublicOwner(stat) && stat.dev === role.dev) {
      const identity = stat
      const checkDir = () => {
        checkParent()
        ownedPublicDirectory(path, identity)
      }
      let names: string[]
      before(path)
      try {
        checkDir()
        names = readdirSync(path)
        checkDir()
      } catch (error) {
        skip(error)
        return
      }
      before(dest)
      checkDest()
      try {
        checkDir()
      } catch (error) {
        skip(error)
        return
      }
      const existing = entryAt(dest)
      let destIdentity: BigIntStats
      if (existing) {
        if (!existing.isDirectory() || !isPublicOwner(existing)) {
          warn()
          return
        }
        destIdentity = existing
      } else {
        mkdirSync(dest, { mode: 0o700 })
        destIdentity = ownedPublicDirectory(dest)
      }
      const checkNewDir = () => {
        checkDest()
        ownedPublicDirectory(dest, destIdentity)
      }
      for (const name of names) copy(join(path, name), join(dest, name), 'any', checkDir, checkNewDir)
    } else if (kind !== 'directory' && isPrivateFile(stat) && stat.dev === role.dev) {
      before(path)
      before(dest)
      let content: Buffer
      try {
        checkParent()
        const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        try {
          const open = fstatSync(fd, { bigint: true })
          if (!isPrivateFile(open) || !samePublicObject(stat, open)) throw new Error('Source file changed')
          content = readFileSync(fd)
          checkParent()
          if (!isPrivateFile(fstatSync(fd, { bigint: true }))) throw new Error('Source file changed')
        } finally {
          closeSync(fd)
        }
      } catch (error) {
        skip(error)
        return
      }
      checkDest()
      // A newer source already provided this file.
      if (entryAt(dest)) return
      writeFileSync(dest, content, { flag: 'wx', mode: 0o600 })
    } else {
      warn()
    }
  }
  copy(join(source, 'sessions'), join(target, 'sessions'), 'directory', checkSource, checkTarget)
  copy(join(source, 'bridge-thread.json'), join(target, 'bridge-thread.json'), 'file', checkSource, checkTarget)
}

function oneLine(path: string): string {
  return path.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ')
}

export function createPublicGeneration(store: GenerationStore, warn: (message: string) => void, before: BeforeStep = () => {}) {
  let seq = Number(store.ids[0]?.slice(0, 12) ?? 0)
  let id: string
  let path: string
  for (;;) {
    if (++seq > 999_999_999_999) throw new PublicHomeError('Public home generation sequence exhausted')
    id = String(seq).padStart(12, '0') + '-' + randomBytes(8).toString('hex')
    path = join(store.directory, id)
    before(path)
    store.check()
    try {
      mkdirSync(path, { mode: 0o700 })
      break
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error
    }
  }
  const generation = ownedPublicDirectory(path)
  const checkGeneration = () => {
    store.check()
    ownedPublicDirectory(path, generation)
  }
  const prepared = new Map<PublicRole, () => void>()
  const warned = new Set<ImportSource>()
  const failed = new Set<ImportSource>()

  return {
    id,
    path,
    prepare(input: PrepareInput) {
      const home = join(path, input.role)
      before(home)
      checkGeneration()
      mkdirSync(home, { mode: 0o700 })
      const role = ownedPublicDirectory(home)
      const checkRole = () => {
        checkGeneration()
        ownedPublicDirectory(home, role)
      }
      for (const source of store.sources) {
        const checkSource = () => {
          store.check()
          return ownedPublicDirectory(source.path, source.identity)
        }
        importHistory({
          source: join(source.path, input.role), target: home, checkSourceParent: checkSource, checkTarget: checkRole, before,
          warn: () => {
            if (warned.has(source)) return
            warned.add(source)
            warn('Skipped unsafe or unreadable public Codex history while importing from ' + oneLine(source.path))
          },
          fail: () => {
            if (failed.has(source)) return
            failed.add(source)
            warn('Could not read public Codex history in ' + oneLine(source.path) +
              '; the folder is kept and the import is retried at the next start')
          },
        })
      }
      const result = preparePublicHome({ ...input, home, beforeCreate: before, checkParents: checkRole })
      prepared.set(input.role, checkRole)
      return result
    },
    /** Paths of the import sources whose history could not be read; each is kept and retried. */
    importFailures(): string[] {
      return [...failed].map(source => source.path)
    },
    /** Generation ids the collection after the start keeps: this one and every failed import source. */
    keep(): string[] {
      return [id, ...[...failed].flatMap(source => source.id === undefined ? [] : [source.id])]
    },
    publish(fault?: PublishFault) {
      const marker = join(path, 'complete.json')
      before(marker)
      checkGeneration()
      for (const role of PUBLIC_ROLES) {
        const check = prepared.get(role)
        if (!check) throw new PublicHomeError('Cannot publish the public generation before both roles are built')
        check()
      }
      const retry = [...failed].map(source => source.id ?? LEGACY)
      publishExclusive(path, 'complete.json', JSON.stringify(retry.length > 0 ? { id, retry } : { id }) + '\n', checkGeneration, fault)
    },
  }
}
