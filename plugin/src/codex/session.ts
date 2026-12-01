import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { CodexRpc, CodexRpcError, object, type CodexEvent, type CodexServerRequest, type Json } from './rpc.js'
import {
  canReplace, hookRole, initialGate, isBusy, reduce, steerTarget,
  type GateEffect, type GateEvent, type GateRecord, type GateState, type RefuseReason, type Source,
  type ThreadStatusType, type TurnStatus,
} from './thread-gate.js'
import { ThreadGateStore, threadGatePath } from './thread-gate-store.js'
import { sameFilePatch, type NativeFileChange } from './file-approval.js'
import { agentTools, type AgentChatActions } from './chat-actions.js'
import type { PreviewToolResult } from './render-preview.js'
import { isRoutineServerCommand } from './server-approval-policy.js'
import { parseMcpApproval } from './mcp-approval.js'
import { parseRateLimits, type CodexLimitWindow } from '../status/codex-limits.js'
import { publicThreadParams, publicTurnParams, type PublicWebSearch } from './public-profile.js'
import { publicSkillsProblem, type PublicAllow } from './multiuser-readiness.js'
import type { SubagentFinished } from './subagent-wake.js'
import { SubagentLedger, subagentLedgerPath } from './subagent-ledger.js'

export type ApprovalDecision = 'accept' | 'decline' | 'cancel'

export type ApprovalRequest = {
  kind: 'command' | 'file' | 'network' | 'stdin' | 'mcp'
  target: string
  cwd?: string
  reason?: string
  notice?: string
  dedupeKey?: string
}
// Codex sandbox modes the bridge may request. 'danger-full-access' is meant only
// for a dedicated unprivileged OS user; with approvals off it means no cards.
export type CodexSandboxMode = 'workspace-write' | 'danger-full-access'

// Per-turn sandbox override of the Codex app-server (v2 TurnStartParams.sandboxPolicy,
// schema of `codex app-server generate-ts`). Every field is required: a partial
// object is rejected by the server, so it must also fail tsc here.
// The bridge never sends externalSandbox; its NetworkAccess enum values are not
// pinned here: <<PLACEHOLDER: NetworkAccess literal values from the generated schema>>.
export type CodexNetworkAccess = string
export type CodexSandboxPolicy =
  | { type: 'dangerFullAccess' }
  | { type: 'readOnly'; networkAccess: boolean }
  | { type: 'externalSandbox'; networkAccess: CodexNetworkAccess }
  | {
    type: 'workspaceWrite'
    writableRoots: string[]
    networkAccess: boolean
    excludeTmpdirEnvVar: boolean
    excludeSlashTmp: boolean
  }

/**
 * The turn gate (thread-gate.ts) refused a start, compaction or /goal before anything was sent to Codex: the
 * thread is busy, holds a goal, sets a goal or is not verified. A refused turn was never sent as turn/start, so
 * its message goes back to the queue head.
 */
export class TurnRefusedError extends Error {
  constructor(readonly reason: RefuseReason | 'refused') {
    super('The Codex main thread cannot take this now: ' + reason)
    this.name = 'TurnRefusedError'
  }
}

// Per-turn options. An untrusted turn answers input the owner did not write (a forward, another agent, the
// subagent wake). It runs in the same thread with the owner's configured mode (owner decision, turn-roles.md 0:
// no per-turn sandbox switch), its input delimited as data; the bridge never lets it reach owner approval
// cards, owner questions or Telegram chat actions.
export interface TurnOptions {
  untrusted?: boolean
  /** Where the input came from; recorded with the turn (turn-roles.md 3.2). */
  source?: Source
  /** Called right before turn/start goes out (after the preflight read): the caller's record is no longer unsent. */
  onSend?: () => void
}

// A model from the App Server's model/list with the reasoning efforts it accepts.
export interface CodexModel {
  name: string
  default: boolean
  efforts: string[]
  defaultEffort?: string
}

const effortName = /^[a-z]{1,16}$/
// A member or guest thread: its own folder, the role instructions, and the
// thread ID saved for that chat key (undefined starts a fresh thread).
export interface PublicTurnProfile {
  cwd: string
  instructions: string
  threadId?: string
  // The role whose public app-server runs this turn (the router needs it; a session ignores it).
  role?: 'member' | 'guest'
  // Called once the thread is open, before the turn starts (a timeout can then interrupt it).
  onThread?: (threadId: string) => void
  // Asked right before turn/start: true (access revoked, lane stopped) ends it interrupted without a turn.
  cancelled?: () => boolean
}

/** What the startup probe read from a fresh public thread. */
export interface PublicProbe {
  reply: Record<string, unknown>
  /** mcpServerStatus/list, every nextCursor page joined; {} when Codex refused a page (fails the check). */
  mcp: Record<string, unknown>
  /** skills/list; absent when Codex refused it (fails the check). */
  skills?: Record<string, unknown>
  /** app/list; absent when Codex refused it (fails the check). */
  apps?: Record<string, unknown>
  /** config/read of the public home (effective features); absent when Codex refused it (fails the check). */
  config?: Record<string, unknown>
}

/** Who a Codex thread belongs to, as the permission hook asks it. */
export type ThreadRole = 'owner' | 'agent' | 'public' | 'guest' | 'unknown'

// Item types that are conversation, not a tool call.
const conversationItems = new Set(['userMessage', 'agentMessage', 'reasoning', 'plan', 'contextCompaction'])

export type PolicyApprovalRequest = ApprovalRequest & {
  kind: 'command' | 'file'
  sessionId?: string
  operation?: { threadId: string; turnId: string; itemId: string }
}

type Settings = {
  cwd: string
  stateFile: string
  env: NodeJS.ProcessEnv
  command?: readonly [string, ...string[]]
  model?: string
  selectedModel?: () => string | undefined
  // Owner-chosen reasoning effort (turn/start `effort`); undefined: the model default.
  selectedEffort?: () => string | undefined
  // Ask for reasoning summaries (turn/start `summary: "auto"`) so the working bubble can show them.
  reasoningSummary?: boolean
  onThread?: (threadId: string) => void
  onProgress?: (kind: string, item?: Record<string, unknown>) => void
  onTurnProgressEnd?: (status: Result['status']) => void
  onActivity?: (event: CodexEvent, currentThread: string | null) => void
  mayRunGoal?: (threadId: string) => boolean
  onGoalResult?: (threadId: string, result: Result) => void
  approve?: (request: ApprovalRequest, signal?: AbortSignal) => Promise<ApprovalDecision>
  riskyApprovals?: boolean
  sandbox?: CodexSandboxMode
  ask?: (questions: unknown, signal?: AbortSignal) => Promise<Record<string, { answers: string[] }>>
  // `tool` is one of agentTools: telegram_action, a component tool or render_preview (text and one PNG).
  chatAction?: (key: string, args: unknown, current: () => boolean, tool: string) =>
    Promise<Awaited<ReturnType<AgentChatActions['call']>> | PreviewToolResult>
  widgetsAvailable?: () => boolean
  // Operational notes without user content, e.g. a fallback the bridge took.
  onWarning?: (message: string) => void
  // Every thread/tokenUsage/updated of any thread (main, side, subagent): the prompt-cache counters.
  onTokenUsage?: (threadId: string, tokenUsage: unknown) => void
  /**
   * Called for the thread the session adopts as its main conversation; idempotent; may throw. Resolves
   * false when nothing could be registered yet (e.g. memory is off): the next turn tries again.
   */
  onMain?: (threadId: string) => Promise<boolean>
  /** Wraps the thread/start, thread/resume or thread/fork that opens the main conversation. */
  aroundMainOpen?: <T>(open: () => Promise<T>) => Promise<T>
  // Public app-server only: `web_search` of its threads (default disabled; live for members that have it).
  publicWebSearch?: PublicWebSearch
  // Public app-server only: the role's allowlist; every newly opened public thread must see exactly
  // these skills (from `home`) in its own folder before its first turn.
  publicAllow?: PublicAllow
  // A thread an older release persisted as a guest discussion (a forwarded post, codex-guests.log). It stays a
  // guest, so a late request from it never reaches owner approvals.
  guestThread?: (threadId: string) => boolean
  // Root relay only (958 item 2): every persisted guest thread, pinned on the relay when it connects, so a
  // fresh relay still refuses an owner-shaped reopen of a former forward thread.
  relayGuestPins?: () => readonly string[]
  // Single session S3b: a subagent of the main thread finished (completed or failed) while the main thread was
  // idle. Codex put its result into the main thread's mailbox and starts no turn for it (subagent-wake.ts).
  /** Returns false when the wake was not taken (it stays pending in the ledger); anything else means taken. */
  onSubagentFinished?: (event: SubagentFinished) => boolean | void
  /** The main thread's turn gate is idle again: queued turns may start (turn-roles.md 4.1). */
  onAdmissible?: () => void
  /** Something the owner must hear about the main thread's turn gate (a collision, an unverifiable thread). */
  onGateAlert?: (code: string) => void
  /** The gate's goal hold changed (thread/goal/updated, thread/goal/set, thread/goal/get). */
  onGoalChange?: (active: boolean) => void
  /** The answer of an owner turn Codex started by itself from a late steer (source pending-input). */
  onObservedResult?: (threadId: string, result: Result, source: Source) => void
}

type StartRequest = {
  kind: 'turn' | 'compact'
  turn: Turn
  text: string
  imagePaths: readonly string[]
  onStarted?: (turnId: string) => void
  onSend?: () => void
  resolve: (result: Result) => void
  reject: (error: Error) => void
  persistFailed?: true
}

/** A public thread whose folder or skills are outside its role's allowlist; it never gets a turn. */
class PublicThreadRefused extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PublicThreadRefused'
  }
}

// Upper bound of mcpServerStatus/list pages the probe follows; more fails the check.
const MCP_STATUS_PAGES = 20

type Result = { status: 'completed' | 'interrupted' | 'failed'; text: string }
type SessionStatus = {
  hasThread: boolean
  model: string | undefined
  // cachePercent: share of the last main request's input read from the prompt cache.
  usage: { usedTokens: number; windowTokens: number; cachePercent?: number } | undefined
}

type Execution = {
  id?: string
  threadId: string
  fileChanges: Map<string, NativeFileChange[]>
}

type Turn = Execution & {
  // Main thread only: the start request this turn belongs to (absent for a turn Codex started).
  token?: number
  stop: boolean
  untrusted?: true
  // Tool items (commands, patches, MCP calls...) a public turn started; it should have none.
  toolItems: number
  lastText: string
  finalText?: string
  children: Map<string, Execution>
  approvedPolicy: Map<string, { kind: PolicyApprovalRequest['kind']; target: string; cwd: string; until: number }>
  finish: (result: Result) => void
  // Hook proof turns: called for every command item Codex may have executed (not declined before it ran).
  onCommandRan?: () => void
}

// What kind of failure an RPC ended with; a plain Error (an in-memory test double) counts as Codex's refusal.
function rpcFailure(error: unknown): CodexRpcError['kind'] {
  return error instanceof CodexRpcError ? error.kind : 'rejected'
}

function isThreadStatus(value: unknown): value is ThreadStatusType {
  return value === 'idle' || value === 'notLoaded' || value === 'active' || value === 'systemError'
}

function isTurnStatus(value: unknown): value is TurnStatus {
  return value === 'completed' || value === 'interrupted' || value === 'failed' || value === 'inProgress'
}

// A command item that may have executed: any numeric exit code (0 or not, a process ran), and any
// result other than declined without an exit code is ambiguous, so it counts as executed (fail closed).
function commandRan(item: Record<string, unknown>): boolean {
  if (item.type !== 'commandExecution') return false
  if (typeof item.exitCode === 'number') return true
  return item.status !== 'declined'
}

function recordFileChange(execution: Execution, item: Record<string, unknown>): void {
  if (item.type !== 'fileChange' || typeof item.id !== 'string' || !Array.isArray(item.changes)) return
  const changes = item.changes.flatMap(entry => {
    const change = object(entry)
    return typeof change.path === 'string' && typeof change.diff === 'string'
      ? [{ path: change.path, diff: change.diff, kind: object(change.kind) }] : []
  })
  if (changes.length === item.changes.length) execution.fileChanges.set(item.id, changes)
}

// Cached input is part of input in Codex token usage; missing or odd numbers give no share.
function cacheShare(input: unknown, cached: unknown): number | undefined {
  if (typeof input !== 'number' || !Number.isFinite(input) || input <= 0 ||
      typeof cached !== 'number' || !Number.isFinite(cached) || cached < 0) return
  return Math.min(100, Math.round(cached / input * 100))
}

function sameShellCommand(native: string, hook: string): boolean {
  // Match Codex's observed Bash argv presentation without evaluating shell syntax.
  const quoted = "'" + hook.replaceAll("'", "'\\''") + "'"
  const shellPrefix = /^(?:\/usr)?\/bin\/bash -(?:l)?c /u.exec(native)?.[0]
  return native === hook || (shellPrefix !== undefined && native.slice(shellPrefix.length) === quoted)
}

function networkDestination(context: unknown): string | undefined {
  const { host, protocol } = object(context)
  if (typeof host !== 'string' || host.length > 255 || !/^[a-zA-Z0-9.:[\]_-]+$/u.test(host) ||
      typeof protocol !== 'string' || !['http', 'https', 'socks5Tcp', 'socks5Udp'].includes(protocol)) return
  return protocol + '://' + host
}

export function readSavedMainThread(stateFile: string): string | null {
  try {
    const saved: unknown = JSON.parse(readFileSync(stateFile, 'utf8'))
    if (saved !== null && (typeof saved !== 'string' || saved.length === 0)) {
      throw new Error('Invalid Codex thread state')
    }
    return saved
  } catch (error) {
    if (object(error).code !== 'ENOENT') throw error
    return null
  }
}

export class CodexSession {
  private readonly pendingServerRequests = new Map<number | string, {
    threadId: string
    turnId: string | undefined
    abort: AbortController
  }>()
  private readonly turnApprovals = new WeakMap<Execution, { pending: Set<string>; declined: Set<string> }>()
  private readonly rpc: CodexRpc
  private threadId: string | null
  private needsResume: boolean
  // The main thread onMain last accepted; a mismatch is retried by getThread.
  private mainRegistered: string | null = null
  // Opening, resuming or reading the main thread outside a turn (not a turn: the gate owns those).
  private opening = false
  // A /stop that came while the main thread was being opened for a turn: that turn never starts.
  private stopBeforeStart = false
  private model: string | undefined
  private usage: SessionStatus['usage']
  private lastActivity = Date.now()
  // The main thread's turn gate (thread-gate.ts) and the per-turn data of its current turn.
  private gate: GateState | undefined
  private gateEpoch = 0
  private readonly gateStore: ThreadGateStore
  private mainTurn: Turn | undefined
  private readonly starts = new Map<number, StartRequest>()
  private readonly goalRequests = new Map<number, { resolve: () => void; reject: (error: Error) => void;
    objective?: string; origin: 'user' | 'automatic' }>()
  private nextToken = 1
  private dispatching = false
  private readonly gateQueue: GateEvent[] = []
  private readonly gateWaiters: Array<() => void> = []
  private readonly startWaiters: Array<() => void> = []
  // Steer history checks wait for the target turn to leave the gate.
  private readonly turnWaiters = new Set<() => void>()
  // The gate's thread reads: only the answer of the latest one is a gate event (a superseded verify read's late
  // "idle" must never answer a later preflight or verification).
  private readSeq = 0
  // reconcileSubagents was asked for while the main thread was not idle: it runs at the next admissible.
  private reconcileWhenIdle = false
  // Item events of a turn id the gate has not bound yet (preflight/starting/verifying), replayed on binding.
  private readonly earlyEvents = new Map<string, Array<{ method: string; params: Json }>>()
  private verifyTimer: ReturnType<typeof setTimeout> | undefined
  private verifyDelayMs = 2000
  // Single session S3b: subagent threads of the main thread, kept past the turn that started them, with the task
  // path Codex gave them and their completions not yet woken; persisted (subagent-ledger.ts). Cleared by /stop
  // and by any change of the main thread.
  private readonly subagents: SubagentLedger
  // The running turn of each known subagent (child thread -> turn id), seen from its turn/started; in memory only.
  private readonly childTurns = new Map<string, string>()
  // Turns of threads being verified as children (verifySubagent), until the read answers or the turn ends.
  private readonly verifyingTurns = new Map<string, string>()
  // Member and guest threads (public lane). They never fork, never become the
  // main thread, and every request from them is declined.
  private readonly publicThreads = new Set<string>()
  private readonly publicTurns = new Map<string, Turn>()
  // Hook proof threads (runHookProof): public too, but never resumed or reused for a chat.
  private readonly proofThreads = new Set<string>()

  constructor(private readonly settings: Settings, onClose: () => void) {
    this.threadId = readSavedMainThread(settings.stateFile)
    this.needsResume = this.threadId !== null
    this.subagents = new SubagentLedger(subagentLedgerPath(settings.stateFile), message => settings.onWarning?.(message))
    this.gateStore = new ThreadGateStore(threadGatePath(settings.stateFile))
    this.onSessionClose = onClose
    this.rpc = new CodexRpc(settings.cwd, settings.env, event => this.receive(event), () => this.rpcClosed(),
      settings.command, request => this.requestApproval(request))
  }

  private readonly onSessionClose: () => void

  // The connection is gone. A main-thread turn is not "over" (behind the root relay it keeps running, D4): the gate
  // closes and admits nothing; the process exits and the next one verifies the thread. Public turns end here.
  private rpcClosed(): void {
    for (const turn of this.publicTurns.values()) turn.finish({ status: 'failed', text: '' })
    if (this.verifyTimer) clearTimeout(this.verifyTimer)
    this.dispatch({ type: 'fatal', reason: 'closed' })
    this.onSessionClose()
  }

  async initialize(): Promise<void> {
    await this.rpc.initialize()
    await this.pinRelayGuests()
    const account = await this.rpc.request('account/read', { refreshToken: false })
    if (object(account.account).type !== 'chatgpt') {
      throw new Error('This private pilot requires a managed ChatGPT login in Codex CLI')
    }
  }

  // A relay without krot/guests/pin (an older install) refuses it: logged, and the bridge's own guest
  // checks (isForwardThread) still hold; the relay pins every guest it sees opened from then on.
  private async pinRelayGuests(): Promise<void> {
    const guests = this.settings.relayGuestPins?.()
    if (!guests) return
    try {
      for (let start = 0; start < guests.length; start += 1000) {
        await this.rpc.request('krot/guests/pin', { threads: guests.slice(start, start + 1000) })
      }
    } catch {
      this.settings.onWarning?.('The root relay did not take the guest thread pins; update codex-root-relay.py')
    }
  }

  /** True while the main thread's gate is not idle (a turn, a mode transition, a check) or the thread is opening. */
  get isRunning(): boolean {
    return this.opening || (this.gate !== undefined && isBusy(this.gate))
  }

  /** The goal hold of the main thread as the gate knows it (turn-roles.md 4.2). */
  get goalActive(): boolean {
    return this.gate?.goal === 'active'
  }

  get quietForMs(): number {
    return Date.now() - this.lastActivity
  }

  async stopBackground(): Promise<boolean> {
    return (await this.rpc.request('krot/background/stop', {})).scheduled === true
  }

  /** True when the main thread's gate is verified idle: no turn runs there, none is starting or settling. */
  async previousTurnIdle(): Promise<boolean> {
    if (!this.threadId) return true
    await this.connectMain()
    return this.gate?.phase === 'idle' && !this.gate.turn
  }

  /**
   * Startup (turn-roles.md 7): resumes the saved main thread and checks it with Codex before anything is admitted.
   * A turn Codex still runs is bound with the role the persisted record gives it.
   */
  async connectMain(): Promise<void> {
    const id = this.threadId
    if (!id) return
    if (this.gate?.thread !== id || this.needsResume) {
      if (this.opening) throw new TurnRefusedError('busy')
      this.opening = true
      try {
        await this.openThread(id)
      } finally {
        this.opening = false
      }
    }
    await this.settledGate()
  }

  async threadIsIdle(threadId: string): Promise<boolean> {
    const result = await this.rpc.request('thread/read', { threadId, includeTurns: false }, 5000)
    const thread = object(result.thread)
    if (thread.id !== threadId) return false
    const status = object(thread.status).type
    return status === 'idle' || status === 'notLoaded'
  }

  async attachGoalThread(): Promise<string> {
    if (this.opening || !canReplace(this.gate)) throw new Error('Current turn is busy')
    return this.getThread()
  }

  async fork(): Promise<string> {
    const source = await this.attachGoalThread()
    const response = await this.mainOpen(() => this.rpc.request('thread/fork', {
      threadId: source, cwd: this.settings.cwd, excludeTurns: true, ...this.permissions(),
    }))
    const id = object(response.thread).id
    if (typeof id !== 'string' || !id || id === source) throw new Error('Codex did not return a forked thread')
    this.saveThread(id)
    this.connectGate(id, false)
    await this.registerMain(id)
    return id
  }

  async openArchive(context: string): Promise<void> {
    if (this.opening || !canReplace(this.gate)) throw new Error('A Codex turn is running')
    this.opening = true
    const previous = this.threadId
    try {
      const threadId = await this.openThread(null)
      await this.injectContext(threadId, context)
    } catch (error) {
      this.saveThread(previous)
      this.needsResume = previous !== null
      throw error
    } finally {
      this.opening = false
    }
  }

  async injectContext(threadId: string, context: string): Promise<void> {
    if (threadId !== this.threadId) throw new Error('Wrong context thread')
    await this.rpc.request('thread/inject_items', {
      threadId, items: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: context }] }],
    })
  }

  async goal(): Promise<Record<string, unknown> | null> {
    if (!this.threadId) return null
    const threadId = this.needsResume ? await this.attachGoalThread() : this.threadId
    const response = await this.rpc.request('thread/goal/get', { threadId })
    const goal = response.goal ? object(response.goal) : null
    // Codex's own statement of the goal feeds the gate's goal hold (turn-roles.md 4.2).
    if (this.gate?.thread === threadId) this.dispatch({ type: 'goalUpdated', status: goal?.status === 'active' ? 'active' : 'off' })
    return goal
  }

  /**
   * /goal (active) goes through the gate: refused while a turn is bound or another goal set is in flight (T35),
   * else sent at once (T21); its turns run with the thread's settings, which are always the owner's. A pause is
   * never held (T24).
   */
  async setGoal(threadId: string, status: 'active' | 'paused', objective?: string,
    origin: 'user' | 'automatic' = 'user'): Promise<void> {
    if (threadId !== this.threadId) throw new Error('Wrong goal thread')
    if (this.gate?.thread !== threadId) {
      if (status === 'paused') {
        await this.rpc.request('thread/goal/set', { threadId, status, origin })
        return
      }
      await this.ensureMain()
    }
    const token = this.nextToken++
    await new Promise<void>((resolve, reject) => {
      this.goalRequests.set(token, { resolve, reject, origin, ...(objective ? { objective } : {}) })
      this.dispatch({ type: 'requestGoal', status, token })
      // A gate that is gone (closed meanwhile) answers nothing: refuse rather than wait forever.
      if (!this.gate && this.goalRequests.delete(token)) reject(new TurnRefusedError('closed'))
    })
  }

  async clearGoal(): Promise<void> {
    if (!this.threadId) return
    const threadId = await this.attachGoalThread()
    await this.rpc.request('thread/goal/clear', { threadId })
  }

  recoverConnection(): void {
    this.rpc.close()
  }

  get status(): SessionStatus {
    return { hasThread: this.threadId !== null, model: this.model ?? this.settings.model, usage: this.usage }
  }

  get currentThread(): string | null {
    return this.threadId
  }

  async resume(id: string): Promise<void> {
    if (this.opening || !canReplace(this.gate)) throw new Error('A Codex turn is running')
    this.opening = true
    try {
      if (id !== this.threadId || this.needsResume) await this.openThread(id)
    } finally {
      this.opening = false
    }
  }

  async models(): Promise<CodexModel[]> {
    const reply = await this.rpc.request('model/list', { limit: 100, includeHidden: false })
    return Array.isArray(reply.data) ? reply.data.map(object)
      .filter(x => typeof x.model === 'string' && x.hidden !== true)
      .map(x => {
        // Only short lowercase names: they go into Telegram callback data and back to turn/start.
        const efforts = Array.isArray(x.supportedReasoningEfforts) ? [...new Set(x.supportedReasoningEfforts
          .map(option => object(option).reasoningEffort)
          .filter((effort): effort is string => typeof effort === 'string' && effortName.test(effort)))] : []
        const fallback = x.defaultReasoningEffort
        return {
          name: x.model as string, default: x.isDefault === true, efforts,
          ...(typeof fallback === 'string' && efforts.includes(fallback) ? { defaultEffort: fallback } : {}),
        }
      }) : []
  }

  async usageLimits(): Promise<CodexLimitWindow[]> {
    return parseRateLimits(await this.rpc.request('account/rateLimits/read', {}))
  }

  async recentTurns(): Promise<{ turns: unknown[]; partial: boolean }> {
    const threadId = this.threadId
    if (!threadId || this.isRunning) throw new Error('A conversation must be available and idle')
    this.opening = true
    try {
      if (this.needsResume) await this.openThread(threadId)
      const turns: unknown[] = []
      let cursor: string | undefined
      for (let page = 0; page < 10; page++) {
        const result = await this.rpc.request('thread/turns/list', {
          threadId, limit: 10, itemsView: 'full', sortDirection: 'desc', ...(cursor ? { cursor } : {}),
        })
        if (!Array.isArray(result.data)) throw new Error('Codex did not return conversation history')
        turns.push(...result.data)
        cursor = typeof result.nextCursor === 'string' ? result.nextCursor : undefined
        if (!cursor) break
      }
      return { turns: turns.reverse(), partial: !!cursor }
    } finally {
      this.opening = false
    }
  }

  /** The latest turns of a side thread, oldest first; the main thread and its busy state are untouched. */
  async sideTurns(threadId: string): Promise<unknown[]> {
    if (!threadId || threadId === this.threadId) throw new Error('Not a side thread')
    // The exact shape the root relay admits for thread/turns/list.
    const result = await this.rpc.request('thread/turns/list', {
      threadId, limit: 10, itemsView: 'full', sortDirection: 'desc',
    })
    if (!Array.isArray(result.data)) throw new Error('Codex did not return conversation history')
    return [...result.data].reverse()
  }

  reset(): void {
    if (this.opening || !canReplace(this.gate)) throw new Error('A Codex turn is running')
    this.saveThread(null)
    this.usage = undefined
    this.model = undefined
  }

  /**
   * Runs one main-thread turn through the turn gate: the gate reads the thread first (Codex steers a turn/start on
   * a busy thread into the running turn, turn_processor.rs:722-763), records the turn, sends turn/start with the
   * owner's mode and settles only on the turn's own turn/completed. Throws TurnRefusedError when the gate says
   * "not now"; nothing was sent then.
   */
  async run(text: string, imagePaths: readonly string[] = [], onStarted?: (turnId: string) => void,
    options: TurnOptions = {}): Promise<Result> {
    const untrusted = !!options.untrusted
    return this.startTurn('turn', text, imagePaths, onStarted, untrusted,
      options.source ?? (untrusted ? 'forward' : 'owner'), options.onSend)
  }

  private async startTurn(kind: StartRequest['kind'], text: string, imagePaths: readonly string[],
    onStarted: ((turnId: string) => void) | undefined, untrusted: boolean, source: Source,
    onSend?: () => void): Promise<Result> {
    this.stopBeforeStart = false
    this.lastActivity = Date.now()
    const threadId = await this.ensureMain()
    if (this.stopBeforeStart) {
      this.stopBeforeStart = false
      return { status: 'interrupted', text: '' }
    }
    const token = this.nextToken++
    return new Promise<Result>((resolve, reject) => {
      const turn: Turn = {
        threadId, token, stop: false, toolItems: 0, lastText: '', fileChanges: new Map(), children: new Map(),
        approvedPolicy: new Map(), finish: () => {}, ...(untrusted ? { untrusted: true as const } : {}),
      }
      this.starts.set(token, { kind, turn, text, imagePaths, ...(onStarted ? { onStarted } : {}),
        ...(onSend ? { onSend } : {}), resolve, reject })
      this.dispatch(kind === 'compact' ? { type: 'requestCompact', token }
        : { type: 'requestStart', role: untrusted ? 'untrusted' : 'owner', source, token })
    })
  }

  // Opens (or resumes) the main thread when needed; its gate then exists. The open itself is not a turn.
  private async ensureMain(): Promise<string> {
    if (this.opening) throw new TurnRefusedError('busy')
    if (this.threadId && this.gate?.thread === this.threadId && !this.needsResume) {
      if (this.mainRegistered !== this.threadId) await this.registerMain(this.threadId)
      await this.settledGate()
      return this.threadId
    }
    if (this.gate && !canReplace(this.gate)) throw new TurnRefusedError('busy')
    this.opening = true
    let threadId: string
    try {
      threadId = await this.getThread()
    } finally {
      this.opening = false
    }
    await this.settledGate()
    return threadId
  }

  // Resolves once the gate is not in the middle of a check of the thread.
  private settledGate(): Promise<void> {
    if (this.gate?.phase !== 'verifying') return Promise.resolve()
    return new Promise(resolve => this.gateWaiters.push(resolve))
  }

  // Resolves once no turn/start of the main thread waits for its response.
  private startSettled(): Promise<void> {
    const phase = this.gate?.phase
    if (phase !== 'preflight' && phase !== 'starting') return Promise.resolve()
    return new Promise(resolve => this.startWaiters.push(resolve))
  }

  // The gate of a thread that was just opened: a fresh (started or forked) thread is idle (T40); a resumed one
  // starts unverified with the persisted record and is checked first (T01).
  private connectGate(threadId: string, resumed: boolean): void {
    if (this.verifyTimer) clearTimeout(this.verifyTimer)
    this.verifyTimer = undefined
    this.verifyDelayMs = 2000
    this.gateEpoch += 1
    this.earlyEvents.clear()
    this.mainTurn = undefined
    if (resumed) {
      this.gate = initialGate(threadId, 'unverified', this.gateStore.read(threadId).turn)
      this.dispatch({ type: 'connect' })
      return
    }
    try {
      this.gateStore.delete()
    } catch {
      // A stale record of another thread reads as no turn anyway.
    }
    this.gate = initialGate(threadId, 'idle')
    for (const check of this.turnWaiters) check()
  }

  /** Feeds one event to the gate and runs its effects; events raised meanwhile are queued, in order. */
  private dispatch(event: GateEvent): GateEffect[] {
    if (!this.gate) return []
    if (this.dispatching) {
      this.gateQueue.push(event)
      return []
    }
    this.dispatching = true
    let first: GateEffect[] | undefined
    try {
      let next: GateEvent | undefined = event
      while (next && this.gate) {
        const { state, effects } = reduce(this.gate, next)
        const before = this.gate
        this.gate = state
        first ??= effects
        this.runEffects(effects, before)
        this.syncMainTurn()
        next = this.gateQueue.shift()
      }
    } finally {
      this.dispatching = false
      this.gateQueue.length = 0
    }
    const phase = this.gate?.phase
    if (phase !== 'verifying') {
      for (const wake of this.gateWaiters.splice(0)) wake()
    }
    if (phase !== 'preflight' && phase !== 'starting') {
      for (const wake of this.startWaiters.splice(0)) wake()
    }
    for (const check of this.turnWaiters) check()
    return first ?? []
  }

  // The per-turn data (text, items, approvals, children) follows the gate's current turn.
  private syncMainTurn(): void {
    const turn = this.gate?.turn
    if (!turn) {
      this.mainTurn = undefined
      return
    }
    const started = turn.token !== undefined ? this.starts.get(turn.token)?.turn : undefined
    if (started) this.mainTurn = started
    else if (!this.mainTurn || this.mainTurn.token !== undefined || this.mainTurn.id !== turn.id) {
      this.mainTurn = {
        threadId: this.gate!.thread, stop: false, toolItems: 0, lastText: '', fileChanges: new Map(),
        children: new Map(), approvedPolicy: new Map(), finish: () => {},
      }
    }
    const data = this.mainTurn
    if (turn.id) data.id = turn.id
    data.stop = turn.stop
    if (turn.role === 'untrusted' || turn.collision) data.untrusted = true
    else delete data.untrusted
  }

  private runEffects(effects: GateEffect[], before: GateState): void {
    let skipSend: number | undefined
    for (const effect of effects) {
      try {
        if (effect.type === 'persist') {
          if (!this.persistGate(effect.record) && before.phase === 'preflight') {
            // Write-ahead: without the record nothing is sent (turn-roles.md 3.2).
            const token = before.turn?.token
            if (token !== undefined) {
              skipSend = token
              const start = this.starts.get(token)
              if (start) start.persistFailed = true
            }
          }
          continue
        }
        if ((effect.type === 'sendTurnStart' || effect.type === 'sendCompact') && effect.token === skipSend) {
          this.gateQueue.push({ type: 'startRefused', token: effect.token })
          continue
        }
        this.runEffect(effect)
      } catch (error) {
        // A throwing callback (onStarted, inbox persistence, Telegram) is logged; it is never a gate event.
        this.settings.onWarning?.('Turn gate effect ' + effect.type + ' failed: ' +
          (error instanceof Error ? error.message : String(error)))
      }
    }
  }

  private persistGate(record: GateRecord): boolean {
    try {
      this.gateStore.write(record)
      return true
    } catch (error) {
      this.settings.onWarning?.('Could not write the turn gate record: ' + (error instanceof Error ? error.message : String(error)))
      return false
    }
  }

  private runEffect(effect: GateEffect): void {
    const gate = this.gate
    if (!gate) return
    const epoch = this.gateEpoch
    const threadId = gate.thread
    const back = (event: GateEvent) => { if (this.gateEpoch === epoch) this.dispatch(event) }
    switch (effect.type) {
      case 'sendRead': {
        // The gate waits for one read at a time: a newer read supersedes every older one still on the wire.
        const seq = ++this.readSeq
        void this.readGateThread(threadId, effect.purpose === 'verify').then(event => {
          if (seq === this.readSeq) back(event)
        })
        return
      }
      case 'sendTurnStart': {
        const start = this.starts.get(effect.token)
        if (!start) return
        // The inbox must record the send before Codex can accept the start.
        try { start.onSend?.() } catch (error) {
          start.persistFailed = true
          back({ type: 'startRefused', token: effect.token })
          this.settings.onWarning?.('Could not mark a turn as sent: ' + (error instanceof Error ? error.message : String(error)))
          return
        }
        const model = this.settings.selectedModel?.() ?? this.settings.model
        const effort = this.settings.selectedEffort?.()
        void this.rpc.request('turn/start', {
          threadId,
          // A turn override stays for later turns; resending an unchanged model is noise.
          ...(model && model !== this.model ? { model } : {}),
          // The effort is sent with every turn: a fresh or resumed thread would otherwise fall back to the model default.
          ...(effort ? { effort } : {}),
          ...(this.settings.reasoningSummary ? { summary: 'auto' } : {}),
          // Every turn, the owner's and a foreign one alike, states the owner's configured mode (turn-roles.md 0).
          ...this.ownerMode(),
          input: [
            { type: 'text', text: start.text, text_elements: [] },
            ...start.imagePaths.map(path => ({ type: 'localImage', path })),
          ],
        }).then(response => {
          if (model) this.model = model
          const id = object(response.turn).id
          back(typeof id === 'string' && id ? { type: 'startOk', token: effect.token, turnId: id }
            : { type: 'startMalformed', token: effect.token })
        }, (error: unknown) => {
          // A timeout closed the connection (fatal); only Codex's own refusal is an outcome here.
          if (rpcFailure(error) === 'rejected') back({ type: 'startRefused', token: effect.token })
        })
        return
      }
      case 'sendCompact':
        void this.rpc.request('thread/compact/start', { threadId }).then(
          () => back({ type: 'compactOk', token: effect.token }),
          (error: unknown) => { if (rpcFailure(error) === 'rejected') back({ type: 'startRefused', token: effect.token }) })
        return
      case 'sendGoalSet': {
        const request = this.goalRequests.get(effect.token)
        void this.rpc.request('thread/goal/set', {
          threadId, status: effect.status, origin: request?.origin ?? 'user',
          ...(request?.objective ? { objective: request.objective, tokenBudget: null } : {}),
        }).then(() => back({ type: 'goalSetOk', token: effect.token }),
          (error: unknown) => { if (rpcFailure(error) === 'rejected') back({ type: 'goalSetRefused', token: effect.token }) })
        return
      }
      case 'sendInterrupt':
        // Codex answers turn/interrupt only once the turn has ended (F12): nobody waits for it, and its answer is not
        // a release; only the turn's own turn/completed is.
        void this.rpc.request('turn/interrupt', { threadId, turnId: effect.turnId }, 600_000).catch((error: unknown) => {
          if (rpcFailure(error) === 'rejected') back({ type: 'interruptRefused', turnId: effect.turnId })
        })
        return
      case 'bound': {
        const start = this.starts.get(effect.token)
        if (!start) return
        start.turn.id = effect.turnId
        for (const event of this.earlyEvents.get(effect.turnId) ?? []) this.receiveTurnEvent(start.turn, event.method, event.params, true)
        this.earlyEvents.clear()
        start.onStarted?.(effect.turnId)
        return
      }
      case 'settle': {
        const start = this.starts.get(effect.token)
        if (!start) return
        this.starts.delete(effect.token)
        this.earlyEvents.clear()
        if (start.persistFailed) start.reject(new TurnRefusedError('persist'))
        else start.resolve({ status: effect.status, text: start.turn.finalText ?? start.turn.lastText })
        return
      }
      case 'refuse': {
        const start = this.starts.get(effect.token)
        if (!start) return
        this.starts.delete(effect.token)
        // Stopped by the owner before anything was sent: an interrupted turn, not one to queue again.
        if (effect.reason === 'stopped') start.resolve({ status: 'interrupted', text: '' })
        else start.reject(new TurnRefusedError(effect.reason))
        return
      }
      case 'observedResult': {
        const data = this.mainTurn?.id === effect.turnId ? this.mainTurn : undefined
        const result: Result = { status: effect.status, text: data?.finalText ?? data?.lastText ?? '' }
        if (effect.source === 'goal') this.settings.onGoalResult?.(threadId, result)
        // A turn Codex started from the owner's late steer is the owner's: its answer goes to him (orchestrator
        // decision on turn-roles.md 12). An unexplained turn's answer is nobody's to deliver.
        else if (effect.source === 'pending-input') this.settings.onObservedResult?.(threadId, result, effect.source)
        return
      }
      case 'goalResult': {
        const request = this.goalRequests.get(effect.token)
        if (!request) return
        this.goalRequests.delete(effect.token)
        if (effect.ok) request.resolve()
        else request.reject(new TurnRefusedError(effect.reason ?? 'refused'))
        return
      }
      case 'steer':
        return
      case 'goalChanged':
        this.settings.onGoalChange?.(effect.active)
        return
      case 'admissible': {
        // A child that finished while the main thread was busy was kept pending: wake it now.
        if (!this.mainRunning()) this.flushSubagents(threadId)
        if (this.reconcileWhenIdle) {
          this.reconcileWhenIdle = false
          void this.reconcileSubagents().catch(() => this.settings.onWarning?.('Could not reconcile subagents'))
        }
        this.settings.onAdmissible?.()
        return
      }
      case 'scheduleVerify': {
        if (this.verifyTimer) clearTimeout(this.verifyTimer)
        const delay = effect.now ? 0 : this.verifyDelayMs
        if (!effect.now) this.verifyDelayMs = Math.min(this.verifyDelayMs * 2, 60_000)
        this.verifyTimer = setTimeout(() => {
          this.verifyTimer = undefined
          back({ type: 'retryVerify' })
        }, delay)
        this.verifyTimer.unref?.()
        return
      }
      case 'warn':
        this.settings.onWarning?.('Turn gate: ' + effect.code)
        return
      case 'alertOwner':
        this.settings.onWarning?.('Turn gate alert: ' + effect.code)
        this.settings.onGateAlert?.(effect.code)
        return
      case 'closeConnection':
        this.rpc.close()
        return
    }
  }

  // thread/read (and, for the startup check of an active thread, the newest turn) as a gate outcome.
  private async readGateThread(threadId: string, withHead: boolean): Promise<GateEvent> {
    try {
      const read = await this.rpc.request('thread/read', { threadId, includeTurns: false }, 5000)
      const thread = object(read.thread)
      const status = object(thread.status).type
      if (thread.id !== threadId || !isThreadStatus(status)) return { type: 'readFailed' }
      if (status !== 'active' || !withHead) return { type: 'readOk', status }
      // The exact shape the root relay admits for thread/turns/list.
      const list = await this.rpc.request('thread/turns/list', {
        threadId, limit: 10, itemsView: 'full', sortDirection: 'desc',
      }, 5000)
      const head = object(Array.isArray(list.data) ? list.data[0] : undefined)
      if (typeof head.id !== 'string' || !isTurnStatus(head.status)) return { type: 'readOk', status }
      this.verifyDelayMs = 2000
      return { type: 'readOk', status, head: { id: head.id, status: head.status } }
    } catch {
      return { type: 'readFailed' }
    }
  }

  /** True when the running turn with this id answers untrusted (agent) input. */
  isUntrustedTurn(threadId: string, turnId: string): boolean {
    return this.runningTurns().some(turn => turn.threadId === threadId && turn.id === turnId && turn.untrusted === true)
  }

  // The owner's configured mode (KROT_CODEX_SANDBOX, approvals as configured). Codex 0.172.0 stores turn/start
  // overrides in the thread settings for every later turn (turn_processor.rs turn_start_inner ->
  // Op::ThreadSettings), so every turn states it and the goal turns Codex starts by itself inherit it.
  private ownerMode(): { approvalPolicy: 'on-request' | 'never'; sandboxPolicy: CodexSandboxPolicy } {
    const { approvalPolicy, sandbox } = this.permissions()
    return {
      approvalPolicy,
      sandboxPolicy: sandbox === 'danger-full-access' ? { type: 'dangerFullAccess' } : this.workspaceWritePolicy(),
    }
  }

  // Writes only inside the bridge workspace; network stays on because agent
  // tasks need git, gh and remote MCP servers. Temp directories keep their default access.
  private workspaceWritePolicy(): CodexSandboxPolicy {
    return {
      type: 'workspaceWrite',
      writableRoots: [resolvePath(this.settings.cwd)],
      networkAccess: true,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    }
  }

  /**
   * Runs one member or guest turn on its own thread with the public profile
   * (read-only, no approvals, no shell, no MCP, no dynamic tools, own folder).
   * A saved thread is resumed with the same profile; one Codex lost starts fresh.
   */
  async runPublic(text: string, profile: PublicTurnProfile):
    Promise<Result & { threadId: string; toolItems: number }> {
    const threadId = await this.openPublicThread(profile)
    return this.runPublicTurn(threadId, text, profile.cwd, profile.onThread, undefined, profile.cancelled)
  }

  /**
   * The startup hook proof (multiuser-readiness.ts proveHookDenial): one turn on a fresh ephemeral
   * thread of this public home with the public profile but the shell tool on, read-only and without
   * approvals, so the model can make the one harmless call the permission hook must deny. The thread
   * is never resumed or reused for a chat. `onCommandRan` hears of every command item that may have executed.
   */
  async runHookProof(cwd: string, prompt: string, onThread: (threadId: string) => void, onCommandRan: () => void):
    Promise<Result & { threadId: string; toolItems: number }> {
    const params = publicThreadParams(cwd, 'Ты проверочный поток: проверяется, что хук запрещает вызов инструмента.', 'disabled')
    const reply = await this.rpc.request('thread/start', {
      ...params, config: { ...object(params.config), 'features.shell_tool': true }, ephemeral: true,
    })
    const id = object(reply.thread).id
    if (typeof id !== 'string' || !id || id === this.threadId || this.publicThreads.has(id)) {
      throw new Error('Codex did not return a hook proof thread ID')
    }
    this.proofThreads.add(id)
    this.publicThreads.add(id)
    return this.runPublicTurn(id, prompt, cwd, onThread, onCommandRan)
  }

  private async runPublicTurn(threadId: string, text: string, cwd: string, onThread?: (threadId: string) => void,
    onCommandRan?: () => void, cancelled?: () => boolean): Promise<Result & { threadId: string; toolItems: number }> {
    if (this.publicTurns.has(threadId)) throw new Error('This public thread is busy')
    let finish!: Turn['finish']
    const completed = new Promise<Result>(resolve => { finish = resolve })
    const turn: Turn = {
      threadId, stop: false, untrusted: true, toolItems: 0, lastText: '',
      fileChanges: new Map(), children: new Map(), approvedPolicy: new Map(), finish,
      ...(onCommandRan ? { onCommandRan } : {}),
    }
    this.publicTurns.set(threadId, turn)
    onThread?.(threadId)
    try {
      // Stopped or cancelled while the thread opened: no turn starts at all.
      if (turn.stop || cancelled?.()) return { status: 'interrupted', text: '', threadId, toolItems: 0 }
      const response = await this.rpc.request('turn/start', {
        threadId,
        ...publicTurnParams(cwd),
        input: [{ type: 'text', text, text_elements: [] }],
      })
      const id = object(response.turn).id
      if (typeof id !== 'string') throw new Error('Codex did not return a public turn ID')
      if (!turn.id) this.setTurnId(turn, id)
      const result = await completed
      return { ...result, threadId, toolItems: turn.toolItems }
    } finally {
      if (this.publicTurns.get(threadId) === turn) this.publicTurns.delete(threadId)
    }
  }

  /** Interrupts the running public turn of this thread; true when there was one. */
  async stopPublic(threadId: string): Promise<boolean> {
    const turn = this.publicTurns.get(threadId)
    if (!turn || turn.stop) return false
    turn.stop = true
    if (turn.id) await this.rpc.request('turn/interrupt', { threadId, turnId: turn.id })
    return true
  }

  /** The role of a thread for the permission hook; only the bridge's own threads are known. */
  threadRole(threadId: string): ThreadRole {
    if (this.publicThreads.has(threadId)) return 'public'
    if (this.isForwardThread(threadId)) return 'guest'
    // The main thread runs owner and untrusted turns one after another: while an untrusted turn runs there it is
    // an agent's. Both roles may use tools (the permission hook's secret hard-deny holds for each); the role tells
    // who the turn answers. The gate answers owner only for a verified thread with no untrusted turn.
    if (threadId === this.threadId) {
      return this.gate?.thread === threadId && hookRole(this.gate) === 'owner' ? 'owner' : 'agent'
    }
    for (const turn of this.runningTurns()) {
      if (turn.children.has(threadId)) return this.roleOfTurn(turn)
    }
    return 'unknown'
  }

  /**
   * threadRole for the permission hook, plus the subagent race: a subagent's first tool call can reach
   * the hook before its turn/started put it in turn.children. Such a thread counts only when thread/read
   * on this (the owner's) app-server shows a subagent spawned under exactly one running turn of this
   * session, in its folder; it then takes that turn's role. A public thread lives on its own
   * app-server and is never vouched for here.
   */
  async resolveThreadRole(threadId: string): Promise<ThreadRole> {
    const known = this.threadRole(threadId)
    if (known !== 'unknown') return known
    if (!this.runningTurns().length) return 'unknown'
    const read = await this.rpc.request('thread/read', { threadId, includeTurns: false }).catch(() => undefined)
    // Rechecked after the await: the thread may have been registered or become public meanwhile.
    const now = this.threadRole(threadId)
    if (now !== 'unknown') return now
    const thread = object(read?.thread)
    const spawn = object(object(object(thread.source).subAgent).thread_spawn)
    if (thread.id !== threadId || thread.cwd !== this.settings.cwd || typeof thread.parentThreadId !== 'string' ||
        spawn.parent_thread_id !== thread.parentThreadId || typeof spawn.depth !== 'number' ||
        !Number.isSafeInteger(spawn.depth) || spawn.depth < 1) return 'unknown'
    const parents = this.runningTurns().filter(turn => turn.threadId === thread.sessionId &&
      (spawn.depth !== 1 || turn.threadId === thread.parentThreadId))
    if (parents.length !== 1) return 'unknown'
    return this.roleOfTurn(parents[0]!)
  }

  private roleOfTurn(turn: Turn): ThreadRole {
    if (this.isForwardThread(turn.threadId)) return 'guest'
    return turn.untrusted ? 'agent' : 'owner'
  }

  /**
   * Startup and /doctor check: opens an ephemeral public thread and returns
   * Codex's reply (sandbox, approvalPolicy, cwd) and what that thread can
   * reach: MCP servers, skills and apps (connectors). A list RPC this Codex
   * refuses comes back undefined; publicCapabilitiesProblem fails it closed.
   */
  async probePublicProfile(cwd: string): Promise<PublicProbe> {
    const reply = await this.rpc.request('thread/start', {
      ...publicThreadParams(cwd, 'Проверка профиля.', this.settings.publicWebSearch), ephemeral: true,
    })
    const id = object(reply.thread).id
    if (typeof id !== 'string' || !id) return { reply, mcp: {} }
    this.publicThreads.add(id)
    const optional = (method: string, params: Record<string, unknown>) =>
      this.rpc.request(method, params, 10_000).catch(() => undefined)
    const [mcp, skills, apps, config] = await Promise.all([
      this.mcpServerStatus(id),
      optional('skills/list', { cwds: [cwd], forceReload: true }),
      optional('app/list', { threadId: id }),
      optional('config/read', { cwd, includeLayers: false }),
    ])
    return { reply, mcp, ...(skills ? { skills } : {}), ...(apps ? { apps } : {}), ...(config ? { config } : {}) }
  }

  // mcpServerStatus/list with every nextCursor page joined; {} on a refused page, a non-null
  // nextCursor when there are more than MCP_STATUS_PAGES pages (both fail the check).
  private async mcpServerStatus(threadId: string): Promise<Record<string, unknown>> {
    const data: unknown[] = []
    let cursor: unknown = null
    for (let page = 0; page < MCP_STATUS_PAGES; page++) {
      const params = typeof cursor === 'string' ? { threadId, cursor } : { threadId }
      const reply = await this.rpc.request('mcpServerStatus/list', params, 10_000).catch(() => undefined)
      if (!reply || !Array.isArray(reply.data)) return {}
      data.push(...reply.data)
      cursor = reply.nextCursor
      if (cursor == null) return { data, nextCursor: null }
      if (typeof cursor !== 'string' || !cursor) return {}
    }
    return { data, nextCursor: cursor }
  }

  private async openPublicThread(profile: PublicTurnProfile): Promise<string> {
    const params = publicThreadParams(profile.cwd, profile.instructions, this.settings.publicWebSearch)
    const saved = profile.threadId
    if (saved && saved !== this.threadId && !this.isForwardThread(saved) && !this.proofThreads.has(saved)) {
      if (this.publicThreads.has(saved)) return saved
      try {
        const reply = await this.rpc.request('thread/resume', { ...params, threadId: saved, excludeTurns: true })
        if (object(reply.thread).id === saved) {
          await this.checkPublicThread(profile.cwd)
          this.publicThreads.add(saved)
          return saved
        }
      } catch (error) {
        if (error instanceof PublicThreadRefused) throw error
        this.settings.onWarning?.('Could not resume a public thread; it starts fresh')
      }
    }
    const reply = await this.rpc.request('thread/start', params)
    const id = object(reply.thread).id
    if (typeof id !== 'string' || !id || id === this.threadId || this.isForwardThread(id)) {
      throw new Error('Codex did not return a public thread ID')
    }
    if (typeof reply.cwd === 'string' && reply.cwd !== profile.cwd) throw new PublicThreadRefused('Codex opened a public thread in another folder')
    await this.checkPublicThread(profile.cwd)
    this.publicThreads.add(id)
    return id
  }

  // Before the first turn of a newly opened public thread: the skills Codex loads for its own
  // folder must be exactly the role's allowlisted copies (a chat folder cannot bring its own).
  private async checkPublicThread(cwd: string): Promise<void> {
    const allow = this.settings.publicAllow
    if (!allow) return
    const skills = await this.rpc.request('skills/list', { cwds: [cwd], forceReload: true }, 10_000).catch(() => undefined)
    const problem = publicSkillsProblem(skills, allow)
    if (problem) {
      this.settings.onWarning?.('A public thread was refused before its first turn: ' + problem)
      throw new PublicThreadRefused(problem)
    }
  }

  // A forward discussion an older release opened (codex-guests.log): a guest for good.
  private isForwardThread(threadId: string): boolean {
    return this.settings.guestThread?.(threadId) === true
  }

  async compact(): Promise<Result['status']> {
    if (this.threadId === null) throw new Error('There is no Codex conversation to compact')
    // T29: an owner-only turn the gate binds from the first turn/started after the `{}` response.
    return (await this.startTurn('compact', '', [], undefined, false, 'compact')).status
  }

  /** The only turn a steer may target (T33): a running owner turn the owner did not stop, never a compaction. */
  get steerableTurn(): string | undefined {
    return this.gate ? steerTarget(this.gate) : undefined
  }

  /**
   * Steers the owner's running turn. A gate refusal returns false and a Codex refusal throws.
   * After the response deadline, a late answer or history can still confirm delivery. If reconciliation
   * runs out of attempts or is cancelled, return false so the owner input can run as its own turn.
   */
  async steer(text: string, messageId: number, imagePaths: readonly string[] = [], expected = this.steerableTurn,
    options: { retryHistory?: false; signal?: AbortSignal } = {}): Promise<boolean> {
    const gate = this.gate
    if (!gate || expected === undefined || options.signal?.aborted) return false
    const admitted = this.dispatch({ type: 'requestSteer', expected }).some(effect => effect.type === 'steer' && effect.admitted)
    if (!admitted) return false
    const epoch = this.gateEpoch
    const settled = (ok: boolean) => { if (this.gateEpoch === epoch) this.dispatch({ type: 'steerSettled', turnId: expected, ok }) }
    const controller = new AbortController()
    const signal = controller.signal
    const { promise: deadline, resolve: onTimeout } = Promise.withResolvers<void>()
    const history = deadline.then(() => this.reconcileSteer(gate.thread, expected, text, signal, options.retryHistory !== false))
    const { promise: cancelled, resolve: cancel } = Promise.withResolvers<false>()
    const onAbort = () => cancel(false)
    options.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const ack = this.rpc.request('turn/steer', {
        threadId: gate.thread,
        expectedTurnId: expected,
        clientUserMessageId: String(messageId),
        input: [{ type: 'text', text, text_elements: [] }, ...imagePaths.map(path => ({ type: 'localImage', path }))],
      }, { timeoutMs: 10_000, onTimeout, signal }).then(reply => {
        if (reply.turnId === expected) return true
        onTimeout()
        return history
      })
      const delivered = await Promise.race([ack, history, cancelled])
      // An uncertain steer may have reached Codex, so it still counts for T26.
      settled(true)
      return delivered
    } catch (error) {
      // A steer Codex may still have taken keeps counting for T26; one it refused does not.
      settled(rpcFailure(error) !== 'rejected')
      throw error
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
      controller.abort()
    }
  }

  // Pending input may appear in a later turn, even after the first history read.
  private async reconcileSteer(threadId: string, turnId: string, text: string, signal: AbortSignal, retry: boolean): Promise<boolean> {
    await this.turnEnded(turnId, signal)
    for (let remaining = retry ? 4 : 1, delay = 250; remaining > 0; remaining--, delay *= 2) {
      signal.throwIfAborted()
      // The exact shape the root relay admits for thread/turns/list.
      const list = await this.rpc.request('thread/turns/list', {
        threadId, limit: 10, itemsView: 'full', sortDirection: 'desc',
      }, 5000).catch((error: unknown) => {
        if (rpcFailure(error) === 'closed') throw error
        return undefined
      })
      const turns = Array.isArray(list?.data) ? list.data.map(object) : []
      const at = turns.findIndex(turn => turn.id === turnId)
      if (at >= 0 && turns.slice(0, at + 1).some(turn => Array.isArray(turn.items) && turn.items.map(object).some(item =>
        item.type === 'userMessage' && Array.isArray(item.content) &&
        item.content.map(object).some(part => part.type === 'text' && part.text === text)))) return true
      if (remaining > 1) await sleep(delay, undefined, { signal })
    }
    return false
  }

  /** Waits until the target leaves the gate or the steer is settled. */
  private turnEnded(turnId: string, signal: AbortSignal): Promise<void> {
    return new Promise(resolve => {
      const check = () => {
        if (!signal.aborted && this.gate?.turn?.id === turnId && this.gate.phase !== 'closed') return
        this.turnWaiters.delete(check)
        signal.removeEventListener('abort', check)
        resolve()
      }
      this.turnWaiters.add(check)
      signal.addEventListener('abort', check)
      check()
    })
  }

  /**
   * Single session S3b: the owner stopped the work. Every subagent turn still running is interrupted first (review
   * server.ts:2117: forgetting alone left it working), then the ledger forgets the children, so one that ends later
   * starts no turn of its own. Returns how many child turns were asked to stop.
   */
  forgetSubagents(): number {
    const running = [...this.childTurns]
    this.childTurns.clear()
    for (const [threadId, turnId] of running) {
      // Codex answers turn/interrupt once the turn has ended (F12): nobody waits for it.
      void this.rpc.request('turn/interrupt', { threadId, turnId }, 600_000).catch(() =>
        this.settings.onWarning?.('Could not interrupt the subagent ' + threadId))
    }
    this.subagents.clear()
    return running.length
  }

  /**
   * Interrupts the main thread's turn (T30/T32). The phase changes only on that turn's own turn/completed; the
   * interrupt's answer is not awaited (Codex holds it until the turn has ended, F12).
   */
  async stop(): Promise<boolean> {
    const children = this.forgetSubagents()
    if (this.opening) {
      this.stopBeforeStart = true
      return true
    }
    if (!this.gate?.turn) return children > 0
    this.dispatch({ type: 'requestStop' })
    return true
  }

  close(): void {
    if (this.verifyTimer) clearTimeout(this.verifyTimer)
    this.rpc.close()
  }

  private async getThread(): Promise<string> {
    if (this.threadId && !this.needsResume && this.gate?.thread === this.threadId) {
      // Retry after an earlier failure: a thread adopted without registration stays a guest's otherwise.
      if (this.mainRegistered !== this.threadId) await this.registerMain(this.threadId)
      return this.threadId
    }
    return this.openThread(this.threadId)
  }

  /** The single call of onMain; a failure is reported and leaves the thread unregistered for the next retry. */
  private async registerMain(id: string): Promise<void> {
    if (!this.settings.onMain) {
      this.mainRegistered = id
      return
    }
    try {
      if (await this.settings.onMain(id)) this.mainRegistered = id
    } catch (error) {
      this.settings.onWarning?.('Could not register the main Codex thread ' + id + ': ' +
        (error instanceof Error ? error.message : String(error)))
    }
  }

  private mainOpen<T>(open: () => Promise<T>): Promise<T> {
    return this.settings.aroundMainOpen ? this.settings.aroundMainOpen(open) : open()
  }

  private permissions(): { approvalPolicy: 'on-request' | 'never'; sandbox: CodexSandboxMode } {
    return {
      approvalPolicy: this.settings.approve ? 'on-request' : 'never',
      sandbox: this.settings.sandbox ?? 'workspace-write',
    }
  }

  private advertisedTools() {
    return this.settings.widgetsAvailable?.() === false
      ? agentTools.filter(tool => tool.name !== 'send_component') : agentTools
  }

  private async openThread(expected: string | null): Promise<string> {
    const model = this.settings.selectedModel?.() ?? this.settings.model
    const options = {
      cwd: this.settings.cwd,
      ...this.permissions(),
      ...(model ? { model } : {}),
    }
    // Registered before thread/resume: a SessionStart hook may resolve the registry during the RPC.
    if (expected && this.mainRegistered !== expected) await this.registerMain(expected)
    const reply = await this.mainOpen(() => expected
      ? this.rpc.request('thread/resume', { ...options, threadId: expected, excludeTurns: true })
      : this.rpc.request('thread/start', {
        ...options,
        ...(this.settings.chatAction ? { dynamicTools: this.advertisedTools() } : {}),
      }))
    const id = object(reply.thread).id
    if (typeof id !== 'string' || !id || (expected && id !== expected)) {
      throw new Error('Codex did not return the expected thread ID')
    }
    this.model = typeof reply.model === 'string' ? reply.model : undefined
    if (id !== this.threadId) this.usage = undefined
    this.saveThread(id)
    this.connectGate(id, expected !== null)
    if (this.mainRegistered !== id) await this.registerMain(id)
    return id
  }

  private saveThread(id: string | null): void {
    const path = this.settings.stateFile
    const tempPath = path + '.' + randomUUID() + '.tmp'
    writeFileSync(tempPath, JSON.stringify(id) + '\n', { mode: 0o600, flag: 'wx' })
    renameSync(tempPath, path)
    if (id !== this.threadId) {
      this.subagents.clear()
      this.childTurns.clear()
    }
    // T40: another main thread drops the old thread's gate; the new one gets its own when it is opened.
    if (this.gate && this.gate.thread !== id) {
      this.gate = undefined
      this.gateEpoch += 1
      this.mainTurn = undefined
      this.earlyEvents.clear()
      if (this.verifyTimer) clearTimeout(this.verifyTimer)
      this.verifyTimer = undefined
    }
    this.threadId = id
    this.needsResume = false
    if (id) this.settings.onThread?.(id)
  }

  private receive(event: CodexEvent): void {
    if (event.method === 'serverRequest/resolved') {
      const { requestId, threadId, turnId } = event.params
      if (typeof requestId === 'number' || typeof requestId === 'string') {
        const request = this.pendingServerRequests.get(requestId)
        if (request && (request.turnId === undefined ? request.threadId === threadId :
          (threadId == null || request.threadId === threadId) && (turnId == null || request.turnId === turnId))) {
          request.abort.abort()
        }
      }
    }
    // Public threads never reach the owner's progress, HUD or mirror, nor become subagents of an owner turn.
    if (typeof event.params.threadId === 'string' && this.publicThreads.has(event.params.threadId)) {
      const turn = this.publicTurns.get(event.params.threadId)
      if (turn) this.receiveTurnEvent(turn, event.method, event.params, false)
      return
    }
    this.settings.onActivity?.(event, this.threadId)
    const { method, params } = event
    if (typeof params.threadId === 'string' && method !== 'thread/status/changed' && params.threadId === this.threadId &&
        (this.gate?.turn !== undefined || method === 'turn/started')) {
      this.lastActivity = Date.now()
    }
    if (method === 'thread/tokenUsage/updated' && typeof params.threadId === 'string') {
      try {
        this.settings.onTokenUsage?.(params.threadId, params.tokenUsage)
      } catch {
        // Statistics only: a failing counter never affects the turn.
      }
    }
    if (method === 'thread/tokenUsage/updated' && params.threadId === this.threadId) {
      const usage = object(params.tokenUsage)
      const last = object(usage.last)
      const usedTokens = last.totalTokens
      const windowTokens = usage.modelContextWindow
      if (typeof usedTokens === 'number' && Number.isFinite(usedTokens) && usedTokens >= 0
          && typeof windowTokens === 'number' && Number.isFinite(windowTokens) && windowTokens > 0) {
        const cachePercent = cacheShare(last.inputTokens, last.cachedInputTokens)
        this.usage = { usedTokens, windowTokens, ...(cachePercent === undefined ? {} : { cachePercent }) }
      }
    }
    const observedId = typeof params.turnId === 'string' ? params.turnId : object(params.turn).id
    const main = typeof params.threadId === 'string' && params.threadId === this.threadId &&
      this.gate?.thread === params.threadId
    if (main && method === 'thread/goal/updated') {
      this.dispatch({ type: 'goalUpdated', status: object(params.goal).status === 'active' ? 'active' : 'off' })
    }
    if (main && typeof observedId === 'string') this.receiveMainTurn(method, params, observedId)
    this.trackSubagent(method, params)
    if (typeof params.threadId === 'string' && params.threadId !== this.threadId && typeof observedId === 'string') {
      // A child can start before the turn/start response bound its parent (the thread was verified idle just before).
      const starting = this.gate?.phase === 'starting' && this.mainTurn && !this.mainTurn.id ? [this.mainTurn] : []
      for (const owner of [...this.runningTurns(), ...starting]) {
        const child = owner.children.get(params.threadId)
        if (method === 'turn/started' && !child && owner.children.size < 128) {
          owner.children.set(params.threadId, { id: observedId, threadId: params.threadId, fileChanges: new Map() })
        } else if (child?.id === observedId) {
          if (method === 'item/started') recordFileChange(child, object(params.item))
          if (method === 'turn/completed') owner.children.delete(params.threadId)
        }
      }
    }
  }

  // Main-thread turn events: turn/started and turn/completed are gate events; items go to the bound turn only, or
  // wait (bounded) for the turn/start response that binds their id.
  private receiveMainTurn(method: string, params: Json, turnId: string): void {
    if (method === 'turn/started') {
      this.dispatch({ type: 'turnStarted', id: turnId })
      if (this.mainTurn?.id === turnId) this.receiveTurnEvent(this.mainTurn, method, params, true)
      return
    }
    if (method === 'turn/completed') {
      const turn = object(params.turn)
      this.dispatch({ type: 'turnCompleted', id: turnId, status: isTurnStatus(turn.status) ? turn.status : 'failed' })
      return
    }
    if (this.mainTurn?.id === turnId) {
      this.receiveTurnEvent(this.mainTurn, method, params, true)
      return
    }
    const phase = this.gate?.phase
    // A start without an id waits through a failed verify read (unverified) for the turn that may be its own.
    if (phase !== 'preflight' && phase !== 'starting' && phase !== 'verifying' &&
        !(phase === 'unverified' && this.gate?.turn?.noId)) return
    const events = this.earlyEvents.get(turnId) ?? []
    if (events.length >= 200 || (!this.earlyEvents.has(turnId) && this.earlyEvents.size >= 8)) return
    events.push({ method, params })
    this.earlyEvents.set(turnId, events)
  }

  /**
   * Single session S3b. A subagent of the main thread is known from Codex's `subAgentActivity` item on the main
   * thread (kind `started`/`interacted`, `agentThreadId`, `agentPath`), or from a turn of another thread that
   * starts while a main-thread turn runs (the bridge's existing child rule). When such a subagent's turn completes
   * or fails while no main-thread turn runs, Codex holds its result in the main thread's mailbox and starts no
   * turn; the bridge is told once. A running main turn reads the mailbox itself; an interrupted child sends none.
   */
  private trackSubagent(method: string, params: Record<string, unknown>): void {
    const threadId = params.threadId
    const main = this.threadId
    if (typeof threadId !== 'string' || !main) return
    if (threadId === main) {
      // The parent turn ended: every child that finished while it ran is woken now (R3: one that ended during the
      // parent's final model request was never read). The wake waits in the inbox behind the turn's own record.
      if (method === 'turn/completed') {
        this.flushSubagents(main)
        return
      }
      if (method !== 'item/started' && method !== 'item/completed') return
      const item = object(params.item)
      if (item.type !== 'subAgentActivity' || typeof item.agentThreadId !== 'string' || item.agentThreadId === main ||
          (item.kind !== 'started' && item.kind !== 'interacted')) return
      this.subagents.remember(main, item.agentThreadId, typeof item.agentPath === 'string' ? item.agentPath : undefined)
      return
    }
    if (method === 'thread/closed') {
      this.subagents.forget(main, threadId)
      return
    }
    const turnId = object(params.turn).id
    // Another thread starting a turn while the main turn runs is a child only when Codex says it spawned it.
    if (method === 'turn/started' && this.mainRunning() && !this.subagents.has(main, threadId)) {
      void this.verifySubagent(main, threadId, typeof turnId === 'string' ? turnId : undefined)
      return
    }
    // A known child's running turn: /stop interrupts it before the ledger forgets the child (review server.ts:2117).
    if (method === 'turn/started' && this.subagents.has(main, threadId) && typeof turnId === 'string') {
      this.childTurns.set(threadId, turnId)
      return
    }
    if (method !== 'turn/completed') return
    if (this.childTurns.get(threadId) === turnId) this.childTurns.delete(threadId)
    if (this.verifyingTurns.get(threadId) === turnId) this.verifyingTurns.delete(threadId)
    const status = object(params.turn).status
    if (status !== 'completed' && status !== 'failed') return
    this.childFinished(main, threadId, typeof turnId === 'string' ? turnId : undefined, status)
  }

  private mainRunning(): boolean {
    return this.gate?.thread === this.threadId && this.gate?.turn !== undefined
  }

  /** A known child's turn finished: one wake per child turn, now when the parent is idle, else when it ends. */
  private childFinished(main: string, threadId: string, turnId: string | undefined, status: 'completed' | 'failed'): void {
    const child = this.subagents.children(main).get(threadId)
    if (!child || (turnId !== undefined && child.reported === turnId)) return
    const event: SubagentFinished = { threadId, ...(turnId ? { turnId } : {}), ...(child.path ? { path: child.path } : {}), status }
    // Durable first (review session.ts:1483): the completion is pending on disk before it counts as reported, and it
    // leaves the ledger only once the inbox took the wake (flushSubagents).
    const kept = this.subagents.addPending(main, event)
    this.subagents.markReported(main, threadId, turnId)
    // Without a turn id a duplicate notification cannot be told apart: the child is dropped after one wake.
    if (!turnId) this.subagents.forget(main, threadId)
    if (this.mainRunning()) {
      if (!kept) this.settings.onWarning?.('The subagent ledger is full; the completion of ' + threadId + ' wakes nothing')
      return
    }
    if (!kept && !this.emitSubagent(event)) {
      this.settings.onWarning?.('The subagent ledger is full; the completion of ' + threadId + ' wakes nothing')
    }
    this.flushSubagents(main)
  }

  /** False when the bridge did not take the wake (stopping, inbox full): the caller keeps it pending. */
  private emitSubagent(event: SubagentFinished): boolean {
    try {
      return this.settings.onSubagentFinished?.(event) !== false
    } catch {
      // The bridge's handler logs its own failures; an event never breaks the session.
      return false
    }
  }

  /** Wakes every pending completion of the main thread; each leaves the ledger only once the bridge took it. */
  private flushSubagents(main: string): void {
    for (const event of this.subagents.pendingOf(main)) {
      if (this.emitSubagent(event)) this.subagents.removePending(main, event)
    }
  }

  // Codex's own record of a spawned child (the approvalExecution check): its parent is the main thread.
  private async verifySubagent(main: string, threadId: string, turnId?: string): Promise<void> {
    if (this.publicThreads.has(threadId) || this.proofThreads.has(threadId) || this.isForwardThread(threadId)) return
    // A turn that ends while Codex is asked about its thread must not stay listed as running (a later /stop would
    // interrupt a finished turn and report a stop): its turn/completed removes it from verifyingTurns meanwhile.
    if (turnId) this.verifyingTurns.set(threadId, turnId)
    const read = await this.rpc.request('thread/read', { threadId, includeTurns: false }).catch(() => undefined)
    const stillRunning = turnId !== undefined && this.verifyingTurns.get(threadId) === turnId
    if (stillRunning) this.verifyingTurns.delete(threadId)
    const thread = object(read?.thread)
    const spawn = object(object(object(thread.source).subAgent).thread_spawn)
    if (thread.id !== threadId || thread.parentThreadId !== main || spawn.parent_thread_id !== main ||
        spawn.depth !== 1 || this.threadId !== main) return
    this.subagents.remember(main, threadId, undefined)
    if (stillRunning) this.childTurns.set(threadId, turnId)
  }

  /**
   * Startup (R3): wakes the completions the last process kept pending, then asks Codex about every known child
   * and wakes each whose latest turn finished and was never reported (it ended while the bridge was down).
   */
  async reconcileSubagents(): Promise<void> {
    const main = this.threadId
    if (!main) return
    // Only on an idle main thread (turn-roles.md 7, step 4): a wake it queues is then admitted the normal way.
    if (this.gate?.thread === main && this.gate.phase !== 'idle') {
      this.reconcileWhenIdle = true
      return
    }
    if (!this.mainRunning()) this.flushSubagents(main)
    // Per child (turn-roles.md 8.3), the same two calls with and without the root relay: thread/read first (Codex's
    // own record must name the main thread as its parent; through the relay this read is what admits the second),
    // then thread/turns/list. A refused or foreign read is reported with the child id; the child stays in the ledger.
    for (const [child] of this.subagents.children(main)) {
      const read = await this.rpc.request('thread/read', { threadId: child, includeTurns: false }, 5000)
        .catch(() => undefined)
      const thread = object(read?.thread)
      const spawn = object(object(object(thread.source).subAgent).thread_spawn)
      if (thread.id !== child || thread.parentThreadId !== main || spawn.parent_thread_id !== main || spawn.depth !== 1) {
        this.settings.onWarning?.('Could not verify the subagent ' + child + ' after the start; it is checked again next time')
        continue
      }
      const turns = await this.sideTurns(child).catch((error: unknown) => {
        this.settings.onWarning?.('Could not read the turns of the subagent ' + child + ': ' +
          (error instanceof Error ? error.message : String(error)))
        return undefined
      })
      const last = object(turns?.at(-1))
      // A child Codex still runs after a restart: /stop interrupts it like one this process saw start.
      if (this.threadId === main && last.status === 'inProgress' && typeof last.id === 'string') {
        this.childTurns.set(child, last.id)
        continue
      }
      if (this.threadId !== main || (last.status !== 'completed' && last.status !== 'failed') ||
          typeof last.id !== 'string') continue
      this.childFinished(main, child, last.id, last.status)
    }
  }

  private receiveTurnEvent(active: Turn, method: string, params: Record<string, unknown>, progress: boolean): void {
    if (method === 'turn/started') {
      const id = object(params.turn).id
      if (!active.id && typeof id === 'string') this.setTurnId(active, id)
      if (progress) this.settings.onProgress?.('turn')
    } else if (method === 'item/started') {
      if (active.id && params.turnId !== active.id) return
      const item = object(params.item)
      if (progress && typeof item.type === 'string') this.settings.onProgress?.(item.type, item)
      if (typeof item.type === 'string' && !conversationItems.has(item.type)) active.toolItems++
      recordFileChange(active, item)
    } else if (method === 'item/completed') {
      if (active.id && params.turnId !== active.id) return
      const item = object(params.item)
      if (commandRan(item)) active.onCommandRan?.()
      if (item.type !== 'agentMessage' || item.delivery === 'async' || typeof item.text !== 'string') return
      if (item.phase === 'final_answer') active.finalText = item.text
      else if (item.phase !== 'commentary') active.lastText = item.text
    } else if (method === 'turn/completed') {
      const turn = object(params.turn)
      if (active.id && turn.id !== active.id) return
      const status = turn.status === 'completed' || turn.status === 'interrupted' ? turn.status : 'failed'
      if (progress) this.settings.onTurnProgressEnd?.(status)
      active.finish({ status, text: active.finalText ?? active.lastText })
    }
  }

  private setTurnId(turn: Turn, id: string): void {
    turn.id = id
    if (turn.stop) {
      void this.rpc.request('turn/interrupt', { threadId: turn.threadId, turnId: id }).catch(() => undefined)
    }
  }

  private runningTurns(): Turn[] {
    return [this.mainTurn, ...this.publicTurns.values()].filter((turn): turn is Turn => !!turn?.id && !turn.stop)
  }

  private async approveInTurn(
    execution: Execution, request: ApprovalRequest, approve: NonNullable<Settings['approve']>, signal?: AbortSignal,
  ): Promise<ApprovalDecision> {
    if (signal?.aborted) return 'cancel'
    if (request.target.length > 3000) return approve(request, signal)
    let state = this.turnApprovals.get(execution)
    if (!state) {
      state = { pending: new Set(), declined: new Set() }
      this.turnApprovals.set(execution, state)
    }

    const key = JSON.stringify([request.kind, request.cwd, request.dedupeKey ?? request.target])
    if (state.pending.has(key) || state.declined.has(key)) return 'decline'
    state.pending.add(key)
    try {
      const decision = await approve(request, signal)
      if (decision === 'decline' && !signal?.aborted) {
        if (state.declined.size >= 128) state.declined.delete(state.declined.values().next().value!)
        state.declined.add(key)
      }
      return decision
    } finally {
      state.pending.delete(key)
    }
  }

  async requestPolicyApproval({ sessionId, operation, ...request }: PolicyApprovalRequest): Promise<ApprovalDecision> {
    await this.startSettled()
    const approve = this.settings.approve
    if (!approve) return 'decline'
    // The hook can identify the session even when it has no turn or tool-use ID.
    if (sessionId !== undefined && operation && sessionId !== operation.threadId) return 'decline'
    const threadId = sessionId ?? operation?.threadId
    // Unidentified (no session, no turn): nothing shows it is not a guest thread, so no owner card.
    if (threadId === undefined) return 'decline'
    if (this.publicThreads.has(threadId) || this.isForwardThread(threadId)) return 'decline'
    if (!operation || !request.cwd) return this.trustedFallback(threadId) ? approve(request) : 'decline'
    const matches = this.runningTurns().filter(turn => turn.threadId === operation.threadId)
      .flatMap(owner => [owner, ...owner.children.values()].filter(execution => execution.id === operation.turnId)
        .map(execution => ({ owner, execution })))
    const scope = matches.length === 1 ? matches[0] : await this.approvalExecution(operation.threadId, operation.turnId)
    if (!scope) return this.trustedFallback(operation.threadId) ? approve(request) : 'decline'
    if (scope.owner.untrusted) return 'decline'
    const { owner, execution } = scope
    const canRecordReceipt = owner.threadId === operation.threadId
    const decision = await this.approveInTurn(execution, canRecordReceipt ? {
      ...request,
      notice: request.kind === 'command'
        ? 'Если эта же команда потребует нативное разрешение, её можно один раз выполнить вне песочницы.'
        : 'Если этот же набор изменений потребует нативное разрешение, его можно один раз применить вне песочницы.',
    } : request, approve)
    if (!this.runningTurns().includes(owner) ||
        (owner !== execution && owner.children.get(execution.threadId) !== execution)) return 'cancel'
    if (decision === 'accept' && canRecordReceipt && owner.approvedPolicy.size < 128) {
      owner.approvedPolicy.set(JSON.stringify([execution.threadId, operation.turnId, operation.itemId]), {
        kind: request.kind, target: request.target, cwd: request.cwd, until: Date.now() + 30_000,
      })
    }
    return decision
  }

  /**
   * An approval request the bridge cannot tie to one execution reaches the owner only when a trusted turn
   * provably runs on that thread (or is its subagent's parent) and no untrusted turn does: a forward's or
   * another agent's turn never gets an owner card, and neither does a request while no turn runs.
   */
  private trustedFallback(threadId: string): boolean {
    const owners = this.runningTurns().filter(turn => turn.threadId === threadId || turn.children.has(threadId))
    return owners.length > 0 && owners.every(turn => !turn.untrusted)
  }

  private async approvalExecution(threadId: string, turnId: string): Promise<{ owner: Turn; execution: Execution } | undefined> {
    const candidates = this.runningTurns()
    const own = candidates.find(turn => turn.threadId === threadId && turn.id === turnId)
    if (own) return { owner: own, execution: own }
    const observing = candidates.filter(turn => turn.children.get(threadId)?.id === turnId)
    if (!observing.length) return
    const read = await this.rpc.request('thread/read', { threadId, includeTurns: false }).catch(() => undefined)
    const thread = object(read?.thread)
    const spawn = object(object(object(thread.source).subAgent).thread_spawn)
    const parents = observing.filter(turn => thread.sessionId === turn.threadId &&
      this.runningTurns().includes(turn) && turn.children.get(threadId)?.id === turnId)
    if (parents.length !== 1 || thread.id !== threadId || thread.cwd !== this.settings.cwd ||
        typeof thread.parentThreadId !== 'string' || spawn.parent_thread_id !== thread.parentThreadId ||
        typeof spawn.depth !== 'number' || !Number.isSafeInteger(spawn.depth) || spawn.depth < 1 ||
        (spawn.depth === 1 && thread.parentThreadId !== parents[0]!.threadId)) return
    const owner = parents[0]!
    return { owner, execution: owner.children.get(threadId)! }
  }

  private async requestApproval({ id, method, params }: CodexServerRequest) {
    // A request that arrives before the turn/start response bound its turn waits for that binding (never binds it).
    await this.startSettled()
    if (method === 'item/tool/call') {
      const { threadId, turnId, callId, namespace, tool, arguments: args } = params
      const run = this.settings.chatAction
      const turn = this.runningTurns().find(turn => turn.threadId === threadId && turn.id === turnId)
      if (!run || !turn || turn.untrusted || namespace !== null || typeof tool !== 'string' ||
          !agentTools.some(entry => entry.name === tool) ||
          typeof callId !== 'string' || !/^[\w.:-]{1,128}$/u.test(callId)) return
      return this.withServerRequest(id, turn.threadId, signal =>
        run(JSON.stringify([threadId, turnId, callId]), args, () => !signal.aborted && this.runningTurns().includes(turn), tool))
    }
    if (method === 'item/tool/requestUserInput') {
      const current = this.mainTurn
      if (!current || current.stop || current.untrusted || current.threadId !== params.threadId ||
          current.id !== params.turnId) return { answers: {} }
      const ask = this.settings.ask
      return { answers: ask
        ? await this.withServerRequest(id, current.threadId, signal => ask(params.questions, signal))
        : {} }
    }
    if (method === 'mcpServer/elicitation/request') {
      const request = parseMcpApproval(params)
      const approve = this.settings.approve
      if (!request || !approve) return { action: 'cancel' }
      const decision = await this.withServerRequest(id, request.threadId, async signal => {
        const scope = await this.approvalExecution(request.threadId, request.turnId)
        if (signal.aborted || !scope || scope.owner.untrusted) return 'cancel'
        const { owner, execution } = scope
        const decision = await this.approveInTurn(execution, request.operation, approve, signal)
        if (signal.aborted || !this.runningTurns().includes(owner) ||
            (owner !== execution && owner.children.get(execution.threadId) !== execution)) return 'cancel'
        return decision
      }, request.turnId).catch(() => 'cancel')
      return decision === 'accept' ? { action: 'accept', content: {} } : { action: decision }
    }
    const commandRequest = method === 'item/commandExecution/requestApproval'
    if (!commandRequest && method !== 'item/fileChange/requestApproval') return undefined

    const approve = this.settings.approve
    if (!approve || typeof params.turnId !== 'string' || typeof params.threadId !== 'string' || typeof params.itemId !== 'string') {
      return { decision: 'decline' }
    }

    const stdin = commandRequest && params.kind === 'writeStdin'
    const network = commandRequest && params.networkApprovalContext != null
    const destination = network ? networkDestination(params.networkApprovalContext) : undefined
    if (commandRequest && (params.additionalPermissions != null ||
        (params.kind && params.kind !== 'command' && !stdin))) return { decision: 'decline' }
    if ((network || stdin) && ((params.environmentId != null && params.environmentId !== 'local') ||
        (params.availableDecisions !== undefined &&
          (!Array.isArray(params.availableDecisions) || !params.availableDecisions.includes('accept'))))) {
      return { decision: 'decline' }
    }
    if (network && (!destination || stdin)) return { decision: 'decline' }
    if (stdin) {
      // App Server 0.171 serializes these exact arguments with shlex_join.
      if (typeof params.approvalId !== 'string' || !/^[\w.:-]{1,128}$/u.test(params.approvalId) ||
          typeof params.command !== 'string' || !/^write_stdin --session-id \d{1,10} [\s\S]+$/u.test(params.command)) {
        return { decision: 'decline' }
      }
    } else if (commandRequest && !network && params.approvalId != null) return { decision: 'decline' }
    if (!commandRequest && params.grantRoot) return { decision: 'decline' }
    const scope = await this.approvalExecution(params.threadId, params.turnId)
    if (!scope || scope.owner.untrusted) return { decision: 'decline' }
    const { owner, execution } = scope
    const changes = commandRequest ? undefined : execution.fileChanges.get(params.itemId)
    const target = destination
      ? destination + (typeof params.command === 'string' && params.command.trim() ? '\n\n' + params.command : '')
      : commandRequest ? params.command
      : changes?.map(change => change.path + '\n' + change.diff).join('\n')
    if (typeof target !== 'string' || !target.trim()) return { decision: 'decline' }
    if (!network && !stdin && (params.environmentId == null || params.environmentId === 'local')) {
      const key = JSON.stringify([params.threadId, params.turnId, params.itemId])
      const receipt = owner.approvedPolicy.get(key)
      owner.approvedPolicy.delete(key)
      if (receipt && receipt.until >= Date.now()) {
        const matches = commandRequest
          ? receipt.kind === 'command' && receipt.cwd === params.cwd && sameShellCommand(target, receipt.target)
          : receipt.kind === 'file' && changes !== undefined && sameFilePatch(receipt.target, receipt.cwd, changes)
        if (matches) return { decision: 'accept' }
      }
    }
    if (this.settings.riskyApprovals && commandRequest && !network && !stdin &&
        (params.environmentId == null || params.environmentId === 'local') &&
        (params.availableDecisions == null || Array.isArray(params.availableDecisions) && params.availableDecisions.includes('accept')) &&
        isRoutineServerCommand(target, params.cwd)) {
      return { decision: 'accept' }
    }
    const decision = await this.withServerRequest(id, execution.threadId, signal => this.approveInTurn(execution, {
      kind: network ? 'network' : stdin ? 'stdin' : commandRequest ? 'command' : 'file',
      target,
      ...(typeof params.cwd === 'string' ? { cwd: params.cwd } : {}),
      ...(typeof params.reason === 'string' ? { reason: params.reason } : {}),
    }, approve, signal)).catch(() => 'decline' as const)
    return { decision: this.runningTurns().includes(owner) &&
      (owner === execution || owner.children.get(execution.threadId) === execution)
      ? stdin && decision === 'decline' ? 'cancel' : decision : 'cancel' }
  }

  private async withServerRequest<T>(
    id: number | string, threadId: string, run: (signal: AbortSignal) => Promise<T>, turnId?: string,
  ): Promise<T> {
    const abort = new AbortController()
    const request = { threadId, turnId, abort }
    this.pendingServerRequests.set(id, request)
    try { return await run(abort.signal) } finally {
      if (this.pendingServerRequests.get(id) === request) this.pendingServerRequests.delete(id)
    }
  }
}
