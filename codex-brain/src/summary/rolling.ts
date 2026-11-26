// Rolling semantic summary (A2): exchanges S1 evicted from `recent.md` wait in
// `state/evicted.jsonl` and are summarized in batches of `SUMMARY_BATCH` (or all of them when a
// boundary forces it) into `recent-summary.md` lines, each with the journal ref of its exchange.
//
// Nothing is lost: a batch stays `pending` until its lines are published; a model failure leaves
// it queued and the next run retries the same refs. The model call runs outside the store lock
// (lock.ts: never a model call under the lock); only the publish step takes it.

import { existsSync, readFileSync } from 'node:fs'

import { z } from 'zod'

import {
  type Clock, EvictedLineSchema, type Exchange, formatSummaryLine, type JournalReader, type JournalRef,
  isReferenceKind, type ProposalStore, type ReceiptStore, SUMMARY_BATCH, type Summarizer, type SummaryLine, SummaryKindSchema,
  type SummaryRunResult,
} from '../contract.js'
import { appendLine, writeFileAtomic } from '../store/atomic.js'
import { withLock } from '../store/lock.js'
import type { ScopePaths } from '../store/paths.js'
import { summaryPrompt, SUMMARY_OUTPUT_SCHEMA } from './prompt.js'
import { addProposals, isProposalKind, type ProposalCandidate } from './proposals.js'
import { readSummaryLines } from './reader.js'
import { citedRef, cleanLineText, isVerbatimFragment, parseModelJson } from './validate.js'

/** Lock wait of the background jobs: longer than a hook's, they are off the turn path. */
export const JOB_LOCK_TIMEOUT_MS = 10_000

export interface RollingSummaryDeps {
  paths: ScopePaths
  journal: JournalReader
  receipts: ReceiptStore
  proposals: ProposalStore
  summarizer: Summarizer
  clock: Clock
  lockTimeoutMs?: number
}

/**
 * Refs whose last status in `evicted.jsonl` is `pending`, in queue order. A ref evicted again after
 * it was summarized joins the end of the queue. Torn or invalid lines are skipped.
 */
export function readEvictedQueue(path: string): JournalRef[] {
  if (!existsSync(path)) return []
  const status = new Map<JournalRef, 'pending' | 'summarized'>()
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    if (raw.trim() === '') continue
    let value: unknown
    try {
      value = JSON.parse(raw)
    } catch {
      continue
    }
    const line = EvictedLineSchema.safeParse(value)
    if (!line.success) continue
    const current = status.get(line.data.ref)
    if (line.data.status === 'pending' && current !== 'pending') {
      status.delete(line.data.ref)
      status.set(line.data.ref, 'pending')
    } else if (line.data.status === 'summarized') status.set(line.data.ref, 'summarized')
  }
  return [...status].filter(([, s]) => s === 'pending').map(([ref]) => ref)
}

const ModelAnswerSchema = z.object({ lines: z.array(z.unknown()) }).passthrough()
const RawLineSchema = z.object({ kind: z.unknown(), text: z.unknown(), ref: z.unknown() }).passthrough()

/** Valid lines of the model's answer; null when the answer is unusable (the batch stays queued). */
function validateSummary(raw: string, batch: readonly Exchange[]): SummaryLine[] | null {
  const answer = ModelAnswerSchema.safeParse(parseModelJson(raw))
  if (!answer.success) return null
  const byRef = new Map(batch.map(exchange => [exchange.ref, exchange]))
  const sources = batch.flatMap(exchange => [exchange.input, exchange.reply].filter((text): text is string => text !== undefined))
  const lines: SummaryLine[] = []
  for (const item of answer.data.lines) {
    const line = RawLineSchema.safeParse(item)
    if (!line.success) continue
    const kind = SummaryKindSchema.safeParse(line.data.kind)
    const text = cleanLineText(line.data.text)
    const cited = citedRef(line.data.ref, byRef)
    if (!kind.success || isReferenceKind(kind.data) || text === null || cited === null || isVerbatimFragment(text, sources)) continue
    // Owner kinds only for the owner's own words; anything else keeps its provenance as its kind.
    lines.push({ kind: cited.source === 'owner' ? kind.data : cited.source, text, ref: cited.ref })
  }
  // Lines were offered but none survived: treat as a failure rather than publish nothing.
  if (answer.data.lines.length > 0 && lines.length === 0) return null
  return lines
}

interface BatchOutcome {
  proposals: number
}

async function summarizeBatch(deps: RollingSummaryDeps, batch: readonly JournalRef[], signal: AbortSignal): Promise<BatchOutcome | null> {
  const exchanges: Exchange[] = []
  for (const ref of batch) {
    const exchange = await deps.journal.get(ref)
    // A ref the journal does not hold has nothing to summarize; it leaves the queue below.
    if (exchange !== null) exchanges.push(exchange)
  }

  let lines: SummaryLine[] = []
  if (exchanges.length > 0) {
    let raw: string
    try {
      raw = await deps.summarizer(summaryPrompt(exchanges), SUMMARY_OUTPUT_SCHEMA, signal)
    } catch {
      return null
    }
    if (signal.aborted) return null
    const valid = validateSummary(raw, exchanges)
    if (valid === null) return null
    lines = valid
  }

  // Proposals first: their ids are content-derived, so a crash before publishing only repeats them.
  const origins = new Map(exchanges.map(exchange => [exchange.ref, exchange.origin]))
  const candidates: ProposalCandidate[] = []
  for (const line of lines) {
    if (!isProposalKind(line.kind)) continue
    const origin = origins.get(line.ref)
    candidates.push({ kind: line.kind, text: line.text, ref: line.ref, ...(origin === undefined ? {} : { origin }) })
  }
  const proposals = await addProposals('summarizer', candidates, deps)

  const batchRefs = new Set(batch)
  await withLock(deps.paths.lockDir, async () => {
    // Replace any earlier lines of these refs (a retry after a crash), keep the rest in order.
    const kept = readSummaryLines(deps.paths.recentSummary).filter(line => !batchRefs.has(line.ref))
    const text = [...kept, ...lines].map(line => `${formatSummaryLine(line)}\n`).join('')
    writeFileAtomic(deps.paths.recentSummary, text)
    const at = deps.clock.now().toISOString()
    for (const ref of batch) appendLine(deps.paths.evicted, JSON.stringify(EvictedLineSchema.parse({ ref, status: 'summarized', at })))
  }, { timeoutMs: deps.lockTimeoutMs ?? JOB_LOCK_TIMEOUT_MS })
  return { proposals }
}

/**
 * Summarizes full batches of queued evictions; with `force` (a session boundary) also the last
 * partial batch. Stops at the first failed batch, which stays queued for the next run.
 */
export async function runRollingSummary(deps: RollingSummaryDeps, signal: AbortSignal, force: boolean): Promise<SummaryRunResult> {
  let queue = readEvictedQueue(deps.paths.evicted)
  const result: SummaryRunResult = { summarized: 0, proposals: 0, queued: queue.length }
  while (!signal.aborted && (queue.length >= SUMMARY_BATCH || (force && queue.length > 0))) {
    const batch = queue.slice(0, SUMMARY_BATCH)
    const outcome = await summarizeBatch(deps, batch, signal)
    if (outcome === null) break
    result.summarized += batch.length
    result.proposals += outcome.proposals
    const next = readEvictedQueue(deps.paths.evicted)
    result.queued = next.length
    // Guard against a loop if the batch is still queued after its publish.
    if (batch.some(ref => next.includes(ref))) break
    queue = next
  }
  return result
}
