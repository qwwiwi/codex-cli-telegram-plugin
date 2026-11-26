// Checks on model output before anything is published (spec §9: "output is validated and redacted
// before publish"). A line that fails a check is dropped whole; no text is ever cut to fit.

import { redactSecrets } from '../../../plugin/src/safety/redact.js'
import { type Exchange, type JournalRef, parseJournalRef, type ReferenceSource, TRUSTED_ORIGINS } from '../contract.js'
import { LINE_TEXT_MAX, REPLY_REF_SUFFIX } from './prompt.js'

/** A line with at least this many words that appears verbatim in a message is a copied fragment. */
export const VERBATIM_MIN_WORDS = 8

/** Parses the model's JSON answer; null when it is not JSON. */
export function parseModelJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return null
  }
}

/**
 * Redacted single-line text, or null: not a string, blank, more than one line, or longer than
 * `LINE_TEXT_MAX` (dropped rather than cut, A2 "never shortens mid-text").
 */
export function cleanLineText(raw: unknown): string | null {
  if (typeof raw !== 'string' || /[\r\n]/.test(raw)) return null
  const text = redactSecrets(raw).replace(/\s+/g, ' ').trim()
  if (text.length === 0 || text.length > LINE_TEXT_MAX) return null
  return text
}

const normalize = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

/**
 * True when `text` contains a run of at least `VERBATIM_MIN_WORDS` consecutive words copied from
 * one of `sources`, also inside a longer line: a cut fragment of a message (A2) or a repeated
 * instruction from the journal (spec §9).
 */
export function isVerbatimFragment(text: string, sources: readonly string[]): boolean {
  const words = normalize(text).split(' ')
  if (words.length < VERBATIM_MIN_WORDS) return false
  const haystacks = sources.map(source => ` ${normalize(source)} `)
  for (let i = 0; i + VERBATIM_MIN_WORDS <= words.length; i++) {
    const run = ` ${words.slice(i, i + VERBATIM_MIN_WORDS).join(' ')} `
    if (haystacks.some(haystack => haystack.includes(run))) return true
  }
  return false
}

export interface Cited {
  ref: JournalRef
  /** `owner`: the owner's own words (trusted origin, owner input); otherwise reference-only. */
  source: 'owner' | ReferenceSource
}

/**
 * Where a model line comes from, decided from the journal, never from the model's say-so: an
 * exchange of an untrusted origin is `not-owner` whatever the line claims; a cited reply, or an
 * exchange with no owner text, is `agent-reply`. Null when the ref is not one of `exchanges`.
 */
export function citedRef(raw: unknown, exchanges: ReadonlyMap<JournalRef, Exchange>): Cited | null {
  if (typeof raw !== 'string') return null
  const reply = raw.endsWith(REPLY_REF_SUFFIX)
  const ref = reply ? raw.slice(0, -REPLY_REF_SUFFIX.length) : raw
  const exchange = parseJournalRef(ref) === null ? undefined : exchanges.get(ref)
  if (exchange === undefined) return null
  if (!TRUSTED_ORIGINS.includes(exchange.origin)) return { ref, source: 'not-owner' }
  if (reply || exchange.input === undefined) return { ref, source: 'agent-reply' }
  return { ref, source: 'owner' }
}

/** The ref when it is well-formed and one of `allowed`; else null. */
export function allowedRef(raw: unknown, allowed: ReadonlySet<JournalRef>): JournalRef | null {
  if (typeof raw !== 'string' || parseJournalRef(raw) === null || !allowed.has(raw)) return null
  return raw
}
