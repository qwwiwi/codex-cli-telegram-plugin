import { randomBytes } from 'node:crypto'
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync,
  type BigIntStats,
} from 'node:fs'
import { join, resolve } from 'node:path'

import {
  isPublicOwner, ownedPublicDirectory, preparePublicHome, PublicHomeError, PUBLIC_ROLES, samePublicObject, type PublicRole,
} from './public-home.js'

export const GENERATION_ID = /^\d{12}-[a-f0-9]{16}$/u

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
  let importId: string | undefined
  let source = root
  let sourceIdentity = rootIdentity
  for (const id of ids) {
    check()
    const path = join(directory, id)
    const stat = entryAt(path)
    if (stat?.isDirectory() && stat.dev === generationsIdentity.dev && isPublicOwner(stat) &&
        isPrivateFile(entryAt(join(path, 'complete.json')))) {
      importId = id
      source = path
      sourceIdentity = stat
      break
    }
  }
  const identities = [rootIdentity, generationsIdentity].map(stat => ({ dev: String(stat.dev), ino: String(stat.ino) }))
  return { root, directory, identities, importId, ids, check, source, sourceIdentity }
}

type GenerationStore = ReturnType<typeof openPublicGenerations>
type PrepareInput = Omit<Parameters<typeof preparePublicHome>[0], 'home' | 'beforeCreate' | 'checkParents'>
type BeforeStep = (path: string) => void

function importHistory(input: {
  source: string; target: string; checkSourceParent: () => BigIntStats; checkTarget: () => void
  before: BeforeStep; warn: () => void
}): void {
  const { source, target, checkSourceParent, checkTarget, before, warn } = input
  let role: BigIntStats
  try {
    const parent = checkSourceParent()
    if (!entryAt(source)) return
    role = ownedPublicDirectory(source)
    if (role.dev !== parent.dev) throw new Error('Source directory device changed')
  } catch {
    warn()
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
    } catch {
      warn()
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
      } catch {
        warn()
        return
      }
      before(dest)
      checkDest()
      try {
        checkDir()
      } catch {
        warn()
        return
      }
      mkdirSync(dest, { mode: 0o700 })
      const destIdentity = ownedPublicDirectory(dest)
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
      } catch {
        warn()
        return
      }
      checkDest()
      writeFileSync(dest, content, { flag: 'wx', mode: 0o600 })
    } else {
      warn()
    }
  }
  copy(join(source, 'sessions'), join(target, 'sessions'), 'directory', checkSource, checkTarget)
  copy(join(source, 'bridge-thread.json'), join(target, 'bridge-thread.json'), 'file', checkSource, checkTarget)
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
  const { source, sourceIdentity } = store
  const checkSource = () => {
    store.check()
    return ownedPublicDirectory(source, sourceIdentity)
  }
  const prepared = new Map<PublicRole, () => void>()
  let warned = false
  const warnImport = () => {
    if (warned) return
    warned = true
    warn('Skipped unsafe or unreadable public Codex history while importing from ' + source.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' '))
  }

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
      importHistory({ source: join(source, input.role), target: home, checkSourceParent: checkSource,
        checkTarget: checkRole, before, warn: warnImport })
      const result = preparePublicHome({ ...input, home, beforeCreate: before, checkParents: checkRole })
      prepared.set(input.role, checkRole)
      return result
    },
    publish() {
      const marker = join(path, 'complete.json')
      before(marker)
      checkGeneration()
      for (const role of PUBLIC_ROLES) {
        const check = prepared.get(role)
        if (!check) throw new PublicHomeError('Cannot publish the public generation before both roles are built')
        check()
      }
      writeFileSync(marker, JSON.stringify({ id }) + '\n', { flag: 'wx', mode: 0o600 })
    },
  }
}
