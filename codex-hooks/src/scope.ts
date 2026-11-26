// Who a managed hook run is for. The managed pack in /etc/codex is host-wide: every Codex user on
// the host runs it. Only the bridge user gets the full pack; every other user gets the PreToolUse
// safety guard alone and nothing else (no context, no gbrain, no files).
//
// The bridge user is the uid the installer recorded in <managedDir>/bridge-uid, installed by root
// with the rest of the pack. The launcher names the managed dir in MANAGED_DIR_ENV (its clean
// environment cannot carry a caller's value). The file counts only when it and its directory are
// root-owned and not writable by group or others, and the real uid of the hook process must equal
// it; anything else (missing, unreadable, malformed, writable) is the safety scope.
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const MANAGED_DIR_ENV = 'CODEX_HOOKS_MANAGED_DIR'
export const BRIDGE_UID_FILE = 'bridge-uid'

// 'full': the whole pack (the bridge user). 'safety': only the PreToolUse safety guard.
export type Scope = 'full' | 'safety'

export function rootOwned(path: string): boolean {
  try { const stat = statSync(path); return stat.uid === 0 && (stat.mode & 0o022) === 0 } catch { return false }
}

// The content of bridge-uid for the installing process.
export function bridgeUidContent(uid: number | undefined = process.getuid?.()): string {
  if (uid === undefined) throw new Error('cannot record the bridge user: this platform has no uid')
  return `${uid}\n`
}

export function hookScope(env: Record<string, string | undefined>, uid: number | undefined = process.getuid?.(),
  owned: (path: string) => boolean = rootOwned): Scope {
  const managedDir = env[MANAGED_DIR_ENV]
  // No managed dir: a user-level install in the installing user's own hooks.json.
  if (!managedDir) return 'full'
  const file = join(managedDir, BRIDGE_UID_FILE)
  if (uid === undefined || !owned(managedDir) || !owned(file)) return 'safety'
  let recorded: string
  try { recorded = readFileSync(file, 'utf8').trim() } catch { return 'safety' }
  return /^\d+$/.test(recorded) && Number(recorded) === uid ? 'full' : 'safety'
}
