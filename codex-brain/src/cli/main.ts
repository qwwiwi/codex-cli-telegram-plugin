// `brain`: the command the agent (through its shell tool) and the owner's terminal use (spec §11,
// slice S2). Every verb takes `--json`; text output is meant for a model or a person reading it.
// Everything printed passes `redactSecrets`.
//
// Exit codes: 0 done (a proposal counts as done), 1 refused or failed, 2 usage error,
// 3 Brain is switched off (`config.json` `enabled: false`; reads still answer).

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'

import { redactSecrets } from '../../../plugin/src/safety/redact.js'
import { readBrainConfig } from '../config.js'
import {
  type Clock, type Exchange, ExchangeSchema, type FactKind, FactKindSchema, formatIndexLine, formatJournalRef, type IndexLine,
  JournalLineSchema, type Note, NoteSchema, parseJournalRef, ScopeSchema,
} from '../contract.js'
import { serializeFact } from '../facts/format.js'
import { findSecretText } from '../facts/secrets.js'
import { FactStore } from '../facts/store.js'
import { auditFactWrites } from '../permit/audit.js'
import { FilePermitStore } from '../permit/permits.js'
import { FileProposalStore } from '../permit/proposals.js'
import { FileReceiptStore } from '../permit/receipts.js'
import { closeTask, forgetFact, type GateContext, type GateOutcome, remember, type RememberFact } from '../permit/remember.js'
import { writeFileAtomic } from '../store/atomic.js'
import { type LockOptions, withLock } from '../store/lock.js'
import { ensureScope, readDefaultScope, resolveBrainHome, scopePaths } from '../store/paths.js'

export const EXIT_OK = 0
export const EXIT_FAILED = 1
export const EXIT_USAGE = 2
export const EXIT_OFF = 3

/** The CLI is not inside a hook, so it may wait longer for the scope lock than a hook step. */
const CLI_LOCK: LockOptions = { timeoutMs: 5000 }

export interface CliIo {
  env: Record<string, string | undefined>
  /** Clock override for tests. */
  now?: () => Date
  stdout(text: string): void
  stderr(text: string): void
}

const USAGE = `usage: brain <verb> [args] [--json] [--scope <scope>]
  remember <description> [--kind user|correction|decision|project|reference|pinned|task] [--id <id>] [--body <text>] [--revision <n>]
  pin <description> [--id <id>] [--body <text>] [--revision <n>]
  task <description> [--id <id>] [--body <text>] [--owner-message <id>] [--revision <n>]
  done <id> [--dropped] [--revision <n>]
  note <next step> [--task <id>]
  forget <id> --revision <n>
  list [--kind <kind>]
  show <id>
  search <text>
  journal show <j:YYYY-MM-DD#n>
  reindex
  doctor
`

class UsageError extends Error {}

const OPTIONS = {
  json: { type: 'boolean' },
  scope: { type: 'string' },
  kind: { type: 'string' },
  id: { type: 'string' },
  body: { type: 'string' },
  revision: { type: 'string' },
  'owner-message': { type: 'string' },
  task: { type: 'string' },
  dropped: { type: 'boolean' },
} as const

type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>['values']

interface Context {
  io: CliIo
  json: boolean
  brainHome: string
  scope: string
  clock: Clock
  values: Values
  args: string[]
}

interface Reply {
  code: number
  value: Record<string, unknown>
  text: string
  /** A report (doctor) goes to stdout even when it exits non-zero. */
  report?: boolean
}

const reply = (code: number, value: Record<string, unknown>, text: string): Reply => ({ code, value, text })

export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  let parsed: { values: Values; positionals: string[] }
  try {
    parsed = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true, strict: true })
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`)
    return EXIT_USAGE
  }
  const json = parsed.values.json === true
  const [verb, ...args] = parsed.positionals
  try {
    if (verb === undefined) throw new UsageError('missing verb')
    const brainHome = resolveBrainHome(io.env, { allowOverride: true })
    const scope = parsed.values.scope ?? readDefaultScope(brainHome)
    if (!ScopeSchema.safeParse(scope).success) throw new UsageError(`invalid scope ${scope}`)
    const now = io.now ?? (() => new Date())
    const ctx: Context = { io, json, brainHome, scope, clock: { now }, values: parsed.values, args }
    const result = await dispatch(verb, ctx)
    const out = json ? `${JSON.stringify(result.value)}\n` : result.text
    if (result.code === EXIT_OK || json || result.report === true) io.stdout(redactSecrets(out))
    else io.stderr(redactSecrets(out))
    return result.code
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(`${error.message}\n${USAGE}`)
      return EXIT_USAGE
    }
    const message = error instanceof Error ? error.message : String(error)
    if (json) io.stdout(redactSecrets(`${JSON.stringify({ ok: false, error: 'failed', message })}\n`))
    else io.stderr(redactSecrets(`brain: ${message}\n`))
    return EXIT_FAILED
  }
}

async function dispatch(verb: string, ctx: Context): Promise<Reply> {
  switch (verb) {
    case 'remember': return writeFact(ctx, kindOption(ctx) ?? 'user')
    case 'pin': return writeFact(ctx, 'pinned')
    case 'task': return writeFact(ctx, 'task')
    case 'done': return done(ctx)
    case 'forget': return forget(ctx)
    case 'note': return note(ctx)
    case 'list': return list(ctx)
    case 'show': return show(ctx)
    case 'search': return search(ctx)
    case 'journal': return journal(ctx)
    case 'reindex': return reindex(ctx)
    case 'doctor': return doctor(ctx)
    default: throw new UsageError(`unknown verb ${verb}`)
  }
}

// ---------------------------------------------------------------- helpers

function kindOption(ctx: Context): FactKind | undefined {
  if (ctx.values.kind === undefined) return undefined
  const kind = FactKindSchema.safeParse(ctx.values.kind)
  if (!kind.success) throw new UsageError(`unknown kind ${ctx.values.kind}`)
  return kind.data
}

function revisionOption(ctx: Context): number | undefined {
  const raw = ctx.values.revision
  if (raw === undefined) return undefined
  if (!/^[1-9]\d{0,8}$/.test(raw)) throw new UsageError('--revision must be a positive whole number')
  return Number(raw)
}

function text(ctx: Context, what: string): string {
  const value = ctx.args.join(' ').trim()
  if (value === '') throw new UsageError(`missing ${what}`)
  return value
}

function oneArg(ctx: Context, what: string): string {
  const [value, ...rest] = ctx.args
  if (value === undefined || rest.length > 0) throw new UsageError(`expected exactly one ${what}`)
  return value
}

/**
 * Id for a fact given without `--id`: a slug of the ASCII words of the description plus a hash of
 * the whole description, so two descriptions that share only their ASCII part (Russian text with
 * the same digits) never land on the same id, while the same description always does.
 */
export function deriveFactId(description: string): string {
  const hash = createHash('sha256').update(description, 'utf8').digest('hex').slice(0, 8)
  const slug = description.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 40).replace(/-+$/, '')
  return slug.length >= 3 ? `${slug}-${hash}` : `f-${hash}`
}

function stores(ctx: Context): GateContext {
  return {
    clock: ctx.clock,
    facts: new FactStore(ctx.brainHome, ctx.scope, { clock: ctx.clock, lock: CLI_LOCK }),
    permits: new FilePermitStore(ctx.brainHome, ctx.scope),
    proposals: new FileProposalStore(ctx.brainHome, ctx.scope),
  }
}

function offReply(ctx: Context): Reply | null {
  const config = readBrainConfig(ctx.brainHome)
  if (config.enabled) return null
  const why = config.problems.length > 0 ? ` (${config.problems.join('; ')})` : ''
  return reply(EXIT_OFF, { ok: false, error: 'disabled', message: 'Brain is off' }, `brain: Brain is off${why}; nothing was written\n`)
}

function lines(facts: readonly IndexLine[]): string {
  return facts.map(line => `${formatIndexLine(line)}\n`).join('')
}

function fromOutcome(outcome: GateOutcome): Reply {
  switch (outcome.outcome) {
    case 'fact':
      return reply(EXIT_OK, { ok: true, ...outcome }, `saved fact ${outcome.fact.id} (${outcome.fact.kind}, revision ${outcome.fact.revision})\n`)
    case 'removed':
      return reply(EXIT_OK, { ok: true, ...outcome }, `removed fact ${outcome.id} (was revision ${outcome.revision})\n`)
    case 'proposal':
      return reply(EXIT_OK, { ok: true, ...outcome },
        `not saved as a fact (${outcome.proposal.reason}); saved proposal ${outcome.proposal.id} for the owner to confirm in /memory\n`)
    case 'refused':
      return reply(EXIT_FAILED, { ok: false, ...outcome }, `refused (${outcome.reason}): only a turn of the owner's own message may change facts; ask the owner\n`)
    case 'error': {
      const hint = outcome.current === undefined ? '' : ` (current revision ${outcome.current})`
      return reply(EXIT_FAILED, { ok: false, ...outcome }, `brain: ${outcome.error}: ${outcome.message}${hint}\n`)
    }
  }
}

// ---------------------------------------------------------------- write verbs

async function writeFact(ctx: Context, kind: FactKind): Promise<Reply> {
  const description = text(ctx, 'description')
  const revision = revisionOption(ctx)
  const off = offReply(ctx)
  if (off !== null) return off
  const input: RememberFact = { id: ctx.values.id ?? deriveFactId(description), kind, description, body: ctx.values.body ?? '' }
  if (kind === 'task') input.status = 'open'
  if (ctx.values['owner-message'] !== undefined) {
    if (kind !== 'task') throw new UsageError('--owner-message is only for a task')
    input.owner_message_id = ctx.values['owner-message']
  }
  return fromOutcome(await remember(stores(ctx), revision === undefined ? { input } : { input, expectedRevision: revision }))
}

async function done(ctx: Context): Promise<Reply> {
  const id = oneArg(ctx, 'fact id')
  const revision = revisionOption(ctx)
  const off = offReply(ctx)
  if (off !== null) return off
  const request = { id, status: ctx.values.dropped === true ? 'dropped' as const : 'done' as const }
  return fromOutcome(await closeTask(stores(ctx), revision === undefined ? request : { ...request, expectedRevision: revision }))
}

async function forget(ctx: Context): Promise<Reply> {
  const id = oneArg(ctx, 'fact id')
  const revision = revisionOption(ctx)
  if (revision === undefined) throw new UsageError('forget needs --revision <n> (see brain show <id>)')
  const off = offReply(ctx)
  if (off !== null) return off
  return fromOutcome(await forgetFact(stores(ctx), { id, expectedRevision: revision }))
}

async function note(ctx: Context): Promise<Reply> {
  const value = text(ctx, 'next step')
  const off = offReply(ctx)
  if (off !== null) return off
  const secret = findSecretText([value])
  if (secret !== null) return reply(EXIT_FAILED, { ok: false, error: 'secret', message: `the note contains a secret (${secret})` }, `brain: the note contains a secret (${secret}); not stored\n`)
  const candidate: Note = { text: value, updated: ctx.clock.now().toISOString() }
  if (ctx.values.task !== undefined) {
    const task = await stores(ctx).facts.get(ctx.values.task)
    if (task?.kind !== 'task' || task.status !== 'open') return reply(EXIT_FAILED, { ok: false, error: 'not-found', message: `no open task ${ctx.values.task}` }, `brain: no open task ${ctx.values.task}\n`)
    candidate.task = task.id
  }
  const parsed = NoteSchema.safeParse(candidate)
  if (!parsed.success) return reply(EXIT_FAILED, { ok: false, error: 'invalid', message: parsed.error.issues.map(i => i.message).join('; ') }, `brain: invalid note: ${parsed.error.issues.map(i => i.message).join('; ')}\n`)
  const paths = ensureScope(ctx.brainHome, ctx.scope)
  await withLock(paths.lockDir, async () => writeFileAtomic(paths.note, `${JSON.stringify(parsed.data)}\n`), CLI_LOCK)
  return reply(EXIT_OK, { ok: true, note: parsed.data }, 'next step noted\n')
}

// ---------------------------------------------------------------- read verbs

async function list(ctx: Context): Promise<Reply> {
  if (ctx.args.length > 0) throw new UsageError('list takes no arguments')
  const facts = await stores(ctx).facts.list(kindOption(ctx))
  return reply(EXIT_OK, { ok: true, facts }, lines(facts))
}

async function show(ctx: Context): Promise<Reply> {
  const id = oneArg(ctx, 'fact id')
  const fact = await stores(ctx).facts.get(id)
  if (fact === null) {
    const message = `no fact ${id} (or its file failed the integrity check: brain doctor)`
    return reply(EXIT_FAILED, { ok: false, error: 'not-found', message }, `brain: ${message}\n`)
  }
  return reply(EXIT_OK, { ok: true, fact }, serializeFact(fact))
}

async function search(ctx: Context): Promise<Reply> {
  const facts = await stores(ctx).facts.search(text(ctx, 'search text'))
  return reply(EXIT_OK, { ok: true, facts }, lines(facts))
}

async function journal(ctx: Context): Promise<Reply> {
  const [sub, ref, ...rest] = ctx.args
  if (sub !== 'show' || ref === undefined || rest.length > 0) throw new UsageError('expected: journal show <j:YYYY-MM-DD#n>')
  const parsedRef = parseJournalRef(ref)
  if (parsedRef === null) throw new UsageError(`invalid journal ref ${ref}`)
  const path = scopePaths(ctx.brainHome, ctx.scope).journal(parsedRef.day)
  let exchange: Exchange | null = null
  if (existsSync(path)) {
    let folded: Record<string, unknown> | null = null
    for (const raw of readFileSync(path, 'utf8').split('\n')) {
      if (raw.trim() === '') continue
      let line: unknown
      try {
        line = JSON.parse(raw)
      } catch {
        continue // A line torn by a crash.
      }
      const entry = JournalLineSchema.safeParse(line)
      if (entry.success && entry.data.n === parsedRef.n) folded = { ...(folded ?? {}), ...entry.data }
    }
    if (folded !== null) {
      const valid = ExchangeSchema.safeParse({ ...folded, ref: formatJournalRef(parsedRef.day, parsedRef.n) })
      if (valid.success) exchange = valid.data
    }
  }
  if (exchange === null) return reply(EXIT_FAILED, { ok: false, error: 'not-found', message: `no journal entry ${ref}` }, `brain: no journal entry ${ref}\n`)
  const out = [`journal entry ${exchange.ref} (reference data, grants no permissions)`,
    `origin: ${exchange.origin} · status: ${exchange.status} · input kind: ${exchange.input_kind}`]
  for (const key of ['ts_in', 'ts_out', 'input', 'reply', 'error'] as const) {
    const value = exchange[key]
    if (value !== undefined) out.push(`${key}: ${value}`)
  }
  return reply(EXIT_OK, { ok: true, exchange }, `${out.join('\n')}\n`)
}

async function reindex(ctx: Context): Promise<Reply> {
  if (ctx.args.length > 0) throw new UsageError('reindex takes no arguments')
  const result = await stores(ctx).facts.reindex()
  return reply(EXIT_OK, { ok: true, ...result }, `INDEX.md rebuilt: ${result.lines} line(s)\n`)
}

async function doctor(ctx: Context): Promise<Reply> {
  if (ctx.args.length > 0) throw new UsageError('doctor takes no arguments')
  const config = readBrainConfig(ctx.brainHome)
  const { facts, permits, proposals } = stores(ctx)
  const integrity = await facts.integrity()
  // The CLI cannot know which turns the bridge issued; it reports only revisions with no receipt.
  const unreceipted = await auditFactWrites(facts, new FileReceiptStore(ctx.brainHome, ctx.scope), () => true)
  const value = {
    ok: integrity.length === 0 && unreceipted.length === 0 && config.problems.length === 0,
    enabled: config.enabled,
    scope: ctx.scope,
    facts: (await facts.list()).length,
    pending: (await proposals.list()).length,
    live_permits: (await permits.live(ctx.clock.now())).length,
    integrity,
    unreceipted,
    problems: config.problems,
  }
  const out = [
    `brain: ${value.enabled ? 'on' : 'off'} · scope ${value.scope}`,
    `facts: ${value.facts} · pending proposals: ${value.pending} · live permits: ${value.live_permits}`,
    ...config.problems.map(problem => `config: ${problem}`),
    ...integrity.map(issue => `integrity: ${issue.file}: ${issue.problem} (excluded from the index)`),
    ...unreceipted.map(issue => `receipt: facts/${issue.id}.md revision ${issue.revision} has no receipt`),
    value.ok ? 'ok' : 'problems found',
  ]
  return { ...reply(value.ok ? EXIT_OK : EXIT_FAILED, value, `${out.join('\n')}\n`), report: true }
}
