import { lstatSync, readdirSync, rmdirSync, statSync, unlinkSync, type BigIntStats } from 'node:fs'
import { dirname, join } from 'node:path'

import { GENERATION_ID, type openPublicGenerations } from './public-generations.js'
import { isPublicOwner, PUBLIC_ROLES, samePublicObject } from './public-home.js'
import { object } from './rpc.js'

type Identity = { dev: string; ino: string }
type GcInput = { root: string; identities: Identity[]; keep?: string; retireImportAuth?: Identity }
type GcResult = { problems: string[]; legacy: string[] }
type Position = { name: string; stat: BigIntStats; parent?: Position }
type Entry = { name: string; stat: BigIntStats; children?: Entry[] }
type BeforeDelete = (path: string) => void

class LostPosition extends Error {}

function at(name: string): BigIntStats | undefined {
  return lstatSync(name, { bigint: true, throwIfNoEntry: false })
}

function current(): BigIntStats {
  return statSync('.', { bigint: true })
}

function safeEntry(stat: BigIntStats, device: bigint): boolean {
  return isPublicOwner(stat) && stat.dev === device &&
    (stat.isDirectory() || stat.isFile() && stat.nlink === 1n)
}

function enter(parent: Position, name: string, expected: BigIntStats): Position {
  const found = at(name)
  if (!found?.isDirectory() || !samePublicObject(found, expected) || !safeEntry(found, expected.dev)) {
    throw new Error('Directory changed')
  }
  process.chdir(name)
  if (!samePublicObject(current(), expected)) throw new LostPosition('Directory changed during entry')
  return { name, stat: expected, parent }
}

function leave(position: Position): void {
  if (!position.parent || !samePublicObject(current(), position.stat)) throw new LostPosition('Lost directory position')
  process.chdir('..')
  if (!samePublicObject(current(), position.parent.stat)) throw new LostPosition('Parent directory changed')
}

function within<T>(parent: Position, name: string, stat: BigIntStats, visit: (position: Position) => T): T {
  const position = enter(parent, name, stat)
  try {
    return visit(position)
  } finally {
    leave(position)
  }
}

// Rewalk the saved names from the anchor at a mutation boundary. A moved directory
// can still be the current inode, so the current inode alone is insufficient.
function verifyPosition(position: Position): void {
  if (!position.parent) {
    if (!samePublicObject(current(), position.stat)) throw new LostPosition('Anchor directory changed')
    return
  }
  leave(position)
  verifyPosition(position.parent)
  try {
    enter(position.parent, position.name, position.stat)
  } catch {
    throw new LostPosition('Directory changed before removal')
  }
}

function requireEntry(name: string, device: bigint, expected?: BigIntStats): BigIntStats {
  const stat = at(name)
  if (!stat || !safeEntry(stat, device) || (expected && !samePublicObject(stat, expected))) {
    throw new Error('Unsafe or changed entry')
  }
  return stat
}

function inspect(position: Position, name: string): Entry {
  const stat = requireEntry(name, position.stat.dev)
  if (!stat.isDirectory()) return { name, stat }
  const children = within(position, name, stat, child => readdirSync('.').map(entry => inspect(child, entry)))
  return { name, stat, children }
}

function removeEntry(parent: Position, path: string, entry: Entry, before: BeforeDelete): void {
  const { name, stat, children } = entry
  if (children !== undefined) {
    within(parent, name, stat, position => {
      const names = readdirSync('.')
      if (names.length !== children.length) throw new Error('Directory contents changed')
      for (const child of children) requireEntry(child.name, position.stat.dev, child.stat)
      for (const child of children) removeEntry(position, join(path, child.name), child, before)
    })
  }
  before(path)
  verifyPosition(parent)
  requireEntry(name, parent.stat.dev, stat)
  if (children === undefined) unlinkSync(name)
  else rmdirSync(name)
}

function retireAuth(position: Position, path: string, role: Entry, before: BeforeDelete): void {
  const auth = role.children?.find(entry => entry.name === 'auth.json')
  if (!auth?.stat.isFile()) return
  within(position, role.name, role.stat, home => removeEntry(home, join(path, role.name, auth.name), auth, before))
}

function matchesIdentity(stat: BigIntStats, expected: Identity | undefined): boolean {
  return expected?.dev === String(stat.dev) && expected.ino === String(stat.ino)
}

function checkedDirectory(name: string, expected: Identity | undefined): BigIntStats {
  const stat = at(name)
  if (!stat?.isDirectory() || !safeEntry(stat, stat.dev) || !matchesIdentity(stat, expected)) {
    throw new Error('Directory changed')
  }
  return stat
}

function displayPath(path: string): string {
  return path.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ')
}

/** Runs in a dedicated Bun process anchored at the state directory. */
export function collectPublicHomes(input: GcInput, before: BeforeDelete = () => {}): GcResult {
  const { root, identities, keep, retireImportAuth } = input
  const result: GcResult = { problems: [], legacy: [] }
  const attempt = (path: string, visit: () => void): void => {
    try {
      visit()
    } catch (error) {
      result.problems.push(displayPath(path))
      if (error instanceof LostPosition) throw error
    }
  }
  try {
    const state: Position = { name: '.', stat: current() }
    const rootStat = checkedDirectory('codex-public', identities[0])
    within(state, 'codex-public', rootStat, homes => {
      const generations = checkedDirectory('generations', identities[1])
      if (generations.dev !== rootStat.dev) throw new Error('Generations device changed')
      within(homes, 'generations', generations, position => {
        for (const name of readdirSync('.')) {
          if (!GENERATION_ID.test(name) || name === keep && !retireImportAuth) continue
          const path = join(root, 'generations', name)
          attempt(path, () => {
            const plan = inspect(position, name)
            if (!plan.children) throw new Error('Expected a generation directory')
            if (name === keep) {
              if (!matchesIdentity(plan.stat, retireImportAuth)) throw new Error('Import source changed')
              // Keep the importable history across interrupted builds. Its old login
              // is unused from this point and would duplicate the new copy.
              within(position, name, plan.stat, generation => {
                for (const role of plan.children ?? []) {
                  if (PUBLIC_ROLES.some(publicRole => publicRole === role.name)) retireAuth(generation, path, role, before)
                }
              })
            } else {
              removeEntry(position, path, plan, before)
            }
          })
        }
      })
      for (const role of PUBLIC_ROLES) {
        const legacy = join(root, role)
        if (!at(role)) continue
        result.legacy.push(displayPath(legacy))
        attempt(legacy, () => {
          const stat = requireEntry(role, rootStat.dev)
          within(homes, role, stat, position => {
            if (!at('auth.json')) return
            const auth = requireEntry('auth.json', rootStat.dev)
            if (!auth.isFile()) throw new Error('Expected a regular login file')
            removeEntry(position, join(legacy, 'auth.json'), { name: 'auth.json', stat: auth }, before)
          })
        })
      }
    })
  } catch {
    result.problems.push(displayPath(root))
  }
  return result
}

export function runPublicGc(store: ReturnType<typeof openPublicGenerations>, keep?: string, retireImportAuth = false): GcResult {
  const fallback = { problems: [displayPath(store.root)], legacy: [] }
  try {
    const source = store.sourceIdentity
    const request: GcInput = {
      root: store.root, identities: store.identities,
      ...(keep === undefined ? {} : { keep }),
      ...(retireImportAuth ? { retireImportAuth: { dev: String(source.dev), ino: String(source.ino) } } : {}),
    }
    const run = Bun.spawnSync([process.execPath, '--no-env-file', import.meta.path, JSON.stringify(request)], {
      cwd: dirname(store.root), env: {}, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: 15_000,
    })
    if (run.exitCode !== 0) return fallback
    const result = object(JSON.parse(run.stdout.toString()))
    if (!Array.isArray(result.problems) || !result.problems.every(path => typeof path === 'string') ||
        !Array.isArray(result.legacy) || !result.legacy.every(path => typeof path === 'string')) return fallback
    return { problems: result.problems, legacy: result.legacy }
  } catch {
    return fallback
  }
}

if (import.meta.main) {
  const input = object(JSON.parse(process.argv[2] ?? ''))
  if (typeof input.root !== 'string' || !Array.isArray(input.identities)) throw new Error('Invalid GC request')
  const parseIdentity = (value: unknown): Identity => {
    const { dev, ino } = object(value)
    if (typeof dev !== 'string' || typeof ino !== 'string') throw new Error('Invalid directory identity')
    return { dev, ino }
  }
  if (input.keep !== undefined && (typeof input.keep !== 'string' || !GENERATION_ID.test(input.keep))) {
    throw new Error('Invalid retained generation')
  }
  const result = collectPublicHomes({
    root: input.root, identities: input.identities.map(parseIdentity),
    ...(input.keep === undefined ? {} : { keep: input.keep }),
    ...(input.retireImportAuth === undefined ? {} : { retireImportAuth: parseIdentity(input.retireImportAuth) }),
  })
  console.log(JSON.stringify(result))
}
