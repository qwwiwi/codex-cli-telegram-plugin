// Thread roles for the Codex permission hook (S4, defence in depth).
//
// The hook runs inside Codex for every tool call and asks the bridge on
// loopback which thread made it. A member or guest thread already has no
// tools by profile; this second layer denies anything that still gets through.

import { object } from './rpc.js'
import type { ThreadRole } from './session.js'

export const THREAD_ROLE_PATH = '/hooks/thread-role'

/**
 * Whether a thread may run tools. With multi-user on, only threads the bridge
 * can vouch for (the owner's own, his subagents, agent turns) may. Public
 * threads and forward discussions are denied in either mode. Single-owner
 * mode permits an unknown thread only while the bridge session is running.
 */
export function threadToolAccess(role: ThreadRole, multiuser: boolean, bridgeRunning = true): boolean {
  if (role === 'public' || role === 'guest') return false
  if (!multiuser) return role !== 'unknown' || bridgeRunning
  return role === 'owner' || role === 'agent'
}

/** What the thread-role endpoint consults; the session is absent before startup. */
export interface ThreadRoleSources {
  /** The persisted forward-discussion list: true for every thread ever opened as a guest. */
  guest: (threadId: string) => boolean
  session: undefined | { threadRole(threadId: string): ThreadRole; resolveThreadRole(threadId: string): Promise<ThreadRole> }
  stopping: boolean
}

/**
 * The bridge side of the endpoint. The persisted guest list comes first, so a forward thread is a
 * guest even before the session exists or while the bridge stops; an unreadable list fails closed
 * as guest. While stopping, only the session's in-memory denials still count (no thread/read): a
 * thread it knows as guest or public keeps that role, anything else is unknown.
 */
export async function bridgeThreadRole(threadId: string, sources: ThreadRoleSources): Promise<ThreadRole> {
  let guest: boolean
  try { guest = sources.guest(threadId) } catch { guest = true }
  if (guest) return 'guest'
  const { session } = sources
  if (!session) return 'unknown'
  if (!sources.stopping) return session.resolveThreadRole(threadId)
  const known = session.threadRole(threadId)
  return known === 'guest' || known === 'public' ? known : 'unknown'
}

/** The hook side: returns the bridge's role answer when it is available. Never throws. */
export async function askThreadRole(port: number, token: string, threadId: unknown):
  Promise<{ role: ThreadRole; allow: boolean } | undefined> {
  if (typeof threadId !== 'string' || !/^[\w:-]{1,128}$/u.test(threadId)) return
  try {
    const result = await fetch('http://127.0.0.1:' + port + THREAD_ROLE_PATH, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ thread_id: threadId }),
    })
    if (!result.ok) return
    const { role, allow } = object(await result.json())
    if (typeof allow !== 'boolean') return undefined
    if (role !== 'owner' && role !== 'agent' && role !== 'guest' && role !== 'public' && role !== 'unknown') return undefined
    return { role, allow }
  } catch {
    return undefined
  }
}
