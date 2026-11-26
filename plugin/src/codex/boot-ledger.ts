// Boot ledger (docs/design/self-update-spec.md, S3 and S4): one record per bridge start in
// <state>/boot-ledger.json, so a restart loop is visible to the next start even when every
// process dies before it can log anything. Reads and writes fail open: a ledger problem must
// never stop the bridge from starting.
import { renameSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'

const MAX_BOOTS = 50
/** Two boots further apart than this do not belong to one restart chain (the Hermes rule). */
export const CHAIN_GAP_MS = 300_000
/** Uptime after the first getUpdates and the Codex handshake that marks a boot healthy. */
export const HEALTHY_UPTIME_MS = 120_000
const BACKOFF_WINDOW_MS = 120_000
const BACKOFF_FREE_BOOTS = 5

const BootSchema = z.object({
  at: z.number(),
  commit: z.string(),
  invocation: z.string(),
  planned: z.boolean(),
  healthyAt: z.number().optional(),
  exit: z.number().int().optional(),
})
const LedgerSchema = z.object({
  v: z.literal(1),
  boots: z.array(BootSchema),
  clearedAt: z.number().optional(),
})
export type BootRecord = z.infer<typeof BootSchema>
export type LedgerState = z.infer<typeof LedgerSchema>

export function emptyLedger(): LedgerState {
  return { v: 1, boots: [] }
}

/**
 * Trailing boots without a health mark, each within CHAIN_GAP_MS of the next one.
 * A negative gap (clock moved backwards) keeps the chain; boots before clearedAt do not count.
 */
export function chainLength(state: LedgerState): number {
  let length = 0
  for (let i = state.boots.length - 1; i >= 0; i--) {
    const boot = state.boots[i]!
    if (boot.healthyAt !== undefined) break
    if (state.clearedAt !== undefined && boot.at < state.clearedAt) break
    const next = state.boots[i + 1]
    if (next && next.at - boot.at > CHAIN_GAP_MS) break
    length++
  }
  return length
}

/** Delay before connecting when more than five boots fell into the last 120 s: min(300, 5·2^(n−5)) s. */
export function backoffDelayMs(bootsInWindow: number): number {
  if (bootsInWindow <= BACKOFF_FREE_BOOTS) return 0
  return Math.min(300, 5 * 2 ** (bootsInWindow - BACKOFF_FREE_BOOTS)) * 1000
}

export interface HealthMarkOptions {
  now?: () => number
  /** Schedules run after ms; returns a cancel function. */
  setTimer?: (run: () => void, ms: number) => () => void
}

/**
 * Healthy = the first successful getUpdates and the Codex handshake, then HEALTHY_UPTIME_MS of uptime
 * counted from bootAt. Calls mark once.
 */
export class HealthMark {
  private seenPoll = false
  private seenHandshake = false
  private cancelTimer: (() => void) | undefined
  private readonly now: () => number
  private readonly setTimer: (run: () => void, ms: number) => () => void

  constructor(private readonly mark: () => void, private readonly bootAt: number, options: HealthMarkOptions = {}) {
    this.now = options.now ?? Date.now
    this.setTimer = options.setTimer ?? ((run, ms) => {
      const timer = setTimeout(run, ms)
      timer.unref?.()
      return () => clearTimeout(timer)
    })
  }

  polled(): void {
    this.seenPoll = true
    this.arm()
  }

  handshake(): void {
    this.seenHandshake = true
    this.arm()
  }

  cancel(): void {
    this.cancelTimer?.()
    this.cancelTimer = undefined
  }

  private arm(): void {
    if (!this.seenPoll || !this.seenHandshake || this.cancelTimer) return
    const wait = Math.max(0, this.bootAt + HEALTHY_UPTIME_MS - this.now())
    this.cancelTimer = this.setTimer(() => this.mark(), wait)
  }
}

export interface BootStart {
  /** Unhealthy boots in the current chain, this one included. */
  chain: number
  /** This start followed an exit 75 of the previous boot. */
  planned: boolean
  /** How long to wait before connecting (S4). */
  delayMs: number
}

export interface BootLedgerOptions {
  now?: () => number
  onError?: (error: unknown, action: string) => void
}

export class BootLedger {
  private readonly path: string
  private readonly now: () => number
  private readonly onError: (error: unknown, action: string) => void
  protected state: LedgerState = emptyLedger()
  private invocation: string | undefined

  constructor(stateDir: string, options: BootLedgerOptions = {}) {
    this.path = join(stateDir, 'boot-ledger.json')
    this.now = options.now ?? Date.now
    this.onError = options.onError ?? (() => undefined)
  }

  /** Records this start and reports the chain it belongs to. */
  begin(boot: { commit: string; invocation: string }): BootStart {
    this.state = this.read()
    const now = this.now()
    const previous = this.state.boots.at(-1)
    const planned = previous?.exit === 75
    this.state.boots.push({ at: now, commit: boot.commit, invocation: boot.invocation, planned })
    this.state.boots = this.state.boots.slice(-MAX_BOOTS)
    this.invocation = boot.invocation
    this.write()
    const recent = this.state.boots.filter(record => now - record.at <= BACKOFF_WINDOW_MS).length
    return { chain: chainLength(this.state), planned, delayMs: backoffDelayMs(recent) }
  }

  /** Marks the current boot healthy (S3 health mark). */
  markHealthy(): void {
    const boot = this.current()
    if (!boot || boot.healthyAt !== undefined) return
    boot.healthyAt = this.now()
    this.write()
  }

  /** Records the exit code of the current boot when the process ends on its own. */
  recordExit(code: number): void {
    const boot = this.current()
    if (!boot) return
    boot.exit = code
    this.write()
  }

  protected current(): BootRecord | undefined {
    return this.state.boots.findLast(boot => boot.invocation === this.invocation)
  }

  private read(): LedgerState {
    let text: string
    try {
      text = readFileSync(this.path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.onError(error, 'read')
      return emptyLedger()
    }
    try {
      const parsed = LedgerSchema.safeParse(JSON.parse(text))
      if (parsed.success) return parsed.data
    } catch { /* corrupt JSON: start over */ }
    this.onError(new Error('Boot ledger is corrupt; starting a new one'), 'parse')
    return emptyLedger()
  }

  protected write(): void {
    const temp = this.path + '.' + process.pid + '.tmp'
    try {
      writeFileSync(temp, JSON.stringify(this.state) + '\n', { mode: 0o600 })
      renameSync(temp, this.path)
    } catch (error) {
      this.onError(error, 'write')
    }
  }
}
