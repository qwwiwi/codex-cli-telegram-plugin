import { afterEach, expect, test } from 'bun:test'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { runPublicGc } from '../../src/codex/public-gc.js'
import { createPublicGeneration, openPublicGenerations } from '../../src/codex/public-generations.js'
import { loadPublicPolicy, PUBLIC_ROLES } from '../../src/codex/public-home.js'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'krot-public-gc-'))
  dirs.push(base)
  const root = join(base, 'codex-public')
  const ownerCodexHome = join(base, 'owner')
  mkdirSync(ownerCodexHome)
  writeFileSync(join(ownerCodexHome, 'auth.json'), '{}')
  writeFileSync(join(ownerCodexHome, 'config.toml'), '[[hooks.PreToolUse]]\n[[hooks.PreToolUse.hooks]]\n' +
    'type = "command"\ncommand = "/opt/bun /opt/codex-permission-hook.js /opt/policy.yaml 8092 /opt/auth-file --thread-role"\n')
  const policy = loadPublicPolicy(base, {})
  const runtime = { bun: '/opt/bun', codex: '/opt/codex', codexBuild: 'test' }
  return { base, root, ownerCodexHome, policy, runtime }
}

test('A4 the child keeps retention bounded across 20 starts with five interrupted builds', () => {
  const { root, policy, runtime, ownerCodexHome } = fixture()
  for (let attempt = 0; attempt < 20; attempt++) {
    const store = openPublicGenerations(root)
    expect(runPublicGc(store, store.importId, true)).toEqual({ problems: [], legacy: [] })
    if (store.importId) {
      const oldState = join(store.directory, store.importId, 'guest', 'bridge-thread.json')
      expect(readFileSync(oldState, 'utf8')).toBe('"saved"')
    }
    const generation = createPublicGeneration(store, () => {})
    const interrupted = attempt >= 9 && attempt < 14
    if (interrupted) {
      generation.prepare({ role: 'member', policy, runtime, ownerCodexHome })
      // Interrupt the second role after the first role has already copied its login.
      expect(() => generation.prepare({ role: 'guest', policy, runtime, ownerCodexHome: join(ownerCodexHome, 'missing') })).toThrow()
    } else {
      for (const role of PUBLIC_ROLES) generation.prepare({ role, policy, runtime, ownerCodexHome })
      if (attempt === 0) writeFileSync(join(generation.path, 'guest', 'bridge-thread.json'), '"saved"')
      generation.publish()
      expect(runPublicGc(store, generation.id)).toEqual({ problems: [], legacy: [] })
    }
    const ids = readdirSync(store.directory)
    expect(ids.length).toBeLessThanOrEqual(interrupted ? 2 : 1)
    for (const role of PUBLIC_ROLES) {
      const logins = ids.filter(id => existsSync(join(store.directory, id, role, 'auth.json')))
      expect(logins).toHaveLength(interrupted && role === 'guest' ? 0 : 1)
    }
  }
})

test('GC pre-walk preserves whole unsafe generations and removes only legacy auth', () => {
  const { base, root } = fixture()
  const store = openPublicGenerations(root)
  const outside = join(base, 'owner', 'keep.txt')
  writeFileSync(outside, 'owner work')
  const legacy = join(root, 'member')
  mkdirSync(legacy)
  writeFileSync(join(legacy, 'auth.json'), '{}')
  writeFileSync(join(legacy, 'keep.txt'), 'legacy work')
  const guest = join(root, 'guest')
  mkdirSync(guest)
  symlinkSync(outside, join(guest, 'auth.json'))
  const bad: string[] = []
  for (const makeUnsafe of [symlinkSync, linkSync]) {
    const generation = createPublicGeneration(openPublicGenerations(root), () => {})
    writeFileSync(join(generation.path, 'a.txt'), 'preserve')
    makeUnsafe(outside, join(generation.path, 'z.txt'))
    bad.push(generation.path)
  }
  const kept = createPublicGeneration(openPublicGenerations(root), () => {})
  const collected = createPublicGeneration(openPublicGenerations(root), () => {})
  writeFileSync(join(collected.path, 'normal.txt'), 'normal')
  const unrelated = join(store.directory, 'unmanaged')
  mkdirSync(unrelated)
  const result = runPublicGc(store, kept.id)
  expect(result.problems.sort()).toEqual([...bad, guest].sort())
  expect(result.legacy.sort()).toEqual([guest, legacy].sort())
  for (const path of bad) expect(readFileSync(join(path, 'a.txt'), 'utf8')).toBe('preserve')
  expect(existsSync(kept.path)).toBe(true)
  expect(existsSync(collected.path)).toBe(false)
  expect(existsSync(unrelated)).toBe(true)
  expect(existsSync(join(legacy, 'auth.json'))).toBe(false)
  expect(readFileSync(join(legacy, 'keep.txt'), 'utf8')).toBe('legacy work')
  expect(readFileSync(outside, 'utf8')).toBe('owner work')
})

test('GC reports a stale store identity without collecting from its replacement', () => {
  const { root } = fixture()
  const store = openPublicGenerations(root)
  const replacement = join(store.directory, '000000000001-0000000000000000')
  // Reuse the existing fixture directory at an unexpected identity.
  const other = fixture()
  const otherStore = openPublicGenerations(other.root)
  mkdirSync(replacement)
  expect(runPublicGc({ ...store, identities: otherStore.identities }).problems).toEqual([root])
  expect(existsSync(replacement)).toBe(true)
})

test('GC preserves login files if the import source identity changes', () => {
  const { root, policy, runtime, ownerCodexHome } = fixture()
  const generation = createPublicGeneration(openPublicGenerations(root), () => {})
  for (const role of PUBLIC_ROLES) generation.prepare({ role, policy, runtime, ownerCodexHome })
  generation.publish()
  const store = openPublicGenerations(root)
  const displaced = generation.path + '-displaced'
  renameSync(generation.path, displaced)
  const replacement = join(generation.path, 'guest')
  mkdirSync(replacement, { recursive: true })
  writeFileSync(join(replacement, 'auth.json'), '{}')
  expect(runPublicGc(store, generation.id, true).problems).toEqual([generation.path])
  expect(existsSync(join(replacement, 'auth.json'))).toBe(true)
  expect(existsSync(join(displaced, 'guest', 'auth.json'))).toBe(true)
})

test('A5 public home construction has no deletion, replacement or truncation primitives', () => {
  for (const file of ['public-home.ts', 'public-generations.ts']) {
    const source = readFileSync(join(import.meta.dir, '../../src/codex', file), 'utf8')
    expect(source).not.toMatch(/\b(?:rmSync|unlinkSync|rmdirSync|renameSync|truncateSync)\b/u)
  }
  const gc = readFileSync(join(import.meta.dir, '../../src/codex/public-gc.ts'), 'utf8')
  expect(gc).not.toContain('recursive')
})
