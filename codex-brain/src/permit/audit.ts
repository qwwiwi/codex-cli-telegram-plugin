// Receipt audit (spec §7.2 integrity, S0 review): permits and receipts are plain files the agent
// could forge with shell access, so the only trustworthy record of which turns exist is the one
// the bridge keeps itself. Every fact write carries a receipt with its turn id (`FactStore.writer`);
// this check compares receipts and the manifest against the bridge's list of issued turn ids and
// reports:
// - `unknown-turn`: a receipt write whose turn id the bridge never issued (forged permit);
// - `no-receipt`: a fact revision in the manifest that no receipt accounts for (manifest edited
//   around the API, or a crash inside a write).
// The bridge (S6) passes its own predicate; the CLI's `doctor` cannot know issued turns and passes
// `() => true`, so it reports only `no-receipt`.

import type { FactId, ReceiptWrite } from '../contract.js'
import type { FactStore } from '../facts/store.js'
import type { FileReceiptStore } from './receipts.js'

export type WriteAuditIssue =
  | { problem: 'unknown-turn'; id: FactId; revision: number; action: ReceiptWrite['action']; turn_id: string }
  | { problem: 'no-receipt'; id: FactId; revision: number }

export async function auditFactWrites(facts: FactStore, receipts: FileReceiptStore, isIssuedTurn: (turnId: string) => boolean): Promise<WriteAuditIssue[]> {
  const issues: WriteAuditIssue[] = []
  const covered = new Set<string>()
  for (const receipt of await receipts.all()) {
    const issued = isIssuedTurn(receipt.turn_id)
    for (const write of receipt.writes) {
      if (write.action !== 'remove') covered.add(`${write.id}#${write.revision}`)
      if (!issued) issues.push({ problem: 'unknown-turn', id: write.id, revision: write.revision, action: write.action, turn_id: receipt.turn_id })
    }
  }
  const manifest = await facts.manifest()
  for (const id of Object.keys(manifest.facts).sort()) {
    const entry = manifest.facts[id]
    if (entry !== undefined && !covered.has(`${id}#${entry.revision}`)) issues.push({ problem: 'no-receipt', id, revision: entry.revision })
  }
  return issues
}
