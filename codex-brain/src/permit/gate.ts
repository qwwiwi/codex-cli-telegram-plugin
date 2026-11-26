// Who may write a fact from a shell tool (spec §7.2, slice plan K12). A tool process does not
// learn its turn id, so the CLI grants owner rights only when exactly one unexpired permit exists
// in the scope and its origin is trusted (`owner-direct`, or `terminal`); everything else turns a
// write into a proposal (or refuses a removal).

import { type Permit, type ProposalReason, type Scope, TRUSTED_ORIGINS } from '../contract.js'

export type WriteRight =
  | { ok: true; permit: Permit }
  | { ok: false; reason: Extract<ProposalReason, 'not-owner-direct' | 'no-permit' | 'expired-permit' | 'several-permits'>; permit?: Permit }

export function decideWriteRight(permits: readonly Permit[], scope: Scope, now: Date): WriteRight {
  const mine = permits.filter(permit => permit.scope === scope)
  const live = mine.filter(permit => Date.parse(permit.expires) > now.getTime())
  if (live.length > 1) return { ok: false, reason: 'several-permits' }
  const only = live[0]
  if (only === undefined) return { ok: false, reason: mine.length > 0 ? 'expired-permit' : 'no-permit' }
  if (!TRUSTED_ORIGINS.includes(only.origin)) return { ok: false, reason: 'not-owner-direct', permit: only }
  return { ok: true, permit: only }
}
