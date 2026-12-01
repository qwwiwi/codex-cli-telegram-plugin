// ThreadGate: one explicit state machine per Codex main thread (docs/design/turn-roles.md, section 3).
//
// It owns admission (one turn at a time on the thread, never a start on a busy thread), the binding of a turn id
// to the request that started it, the role of the turn on the thread (owner or foreign input), the /goal hold,
// steer admission, and the answers "not now" (refuse) and "now" (admissible) for queued turns. It is a pure
// reducer: (state, event) -> (state, effects). No timers, no I/O, no await; CodexSession executes the effects and
// feeds RPC outcomes and notifications back.
//
// Every turn runs with the owner's configured mode (owner decision, turn-roles.md 0): the gate never changes the
// thread's sandbox or approval settings. The role only decides what the bridge itself lets a turn do (owner
// approval cards, owner questions, Telegram chat actions) and whose answer a turn is.

export type Role = 'owner' | 'untrusted'
export type Source = 'owner' | 'forward' | 'webhook' | 'wake' | 'goal' | 'compact' | 'pending-input' | 'unknown'
export type Phase =
  | 'unverified'
  | 'verifying'
  | 'idle'
  | 'preflight'
  | 'starting'
  | 'running'
  | 'goal-setting'
  | 'closed'
export type TurnStatus = 'completed' | 'interrupted' | 'failed' | 'inProgress'
export type ResultStatus = 'completed' | 'interrupted' | 'failed'
export type ThreadStatusType = 'idle' | 'notLoaded' | 'active' | 'systemError'
export type RefuseReason = 'busy' | 'goal' | 'transition' | 'unverified' | 'thread-not-idle' | 'stopped' | 'persist' | 'closed'

export interface GateTurn {
  role: Role
  source: Source
  /** Bound only from a turn/start response (T10-T12), a verify read (T04) or an observed turn/started (T25-T27, T29). */
  id?: string
  /** Local handle of the start request; absent for a turn the bridge did not start. */
  token?: number
  stop: boolean
  steers: number
  collision?: true
  /** Compaction only: thread/compact/start answered `{}`; the next turn/started is the compaction turn. */
  compactAcked?: true
  /** The start was accepted without a usable turn id (T13): only a turn seen starting after the send may be its own. */
  noId?: true
}

export interface GateState {
  thread: string
  phase: Phase
  goal: 'off' | 'active'
  turn?: GateTurn
  /** Turn ids bound or observed on this thread, newest last, at most 32. */
  seen: string[]
  /** `seen` as it was when the current turn/start was sent (T12). */
  seenAtSend: string[]
  /** Events of unbound turn ids while preflight/starting (and while a start without an id is verified). */
  early: Record<string, 'started' | ResultStatus>
  /** Ids of `early` whose turn/started was observed: only such a turn may be a start's own (a bare completion is not). */
  earlyStarted: string[]
  /** thread/goal/set (active) in flight. */
  goalInFlight?: number
  goalByBridge: boolean
  lastOwnerTurnSteered: boolean
  verifyFailures: number
  alerted: string[]
}

export interface GateRecord {
  v: 1
  thread: string
  turn?: { role: Role; source: Source; id?: string }
}

export type GateEvent =
  | { type: 'connect' }
  | { type: 'retryVerify' }
  | { type: 'requestStart'; role: Role; source: Source; token: number }
  | { type: 'requestCompact'; token: number }
  | { type: 'requestSteer'; expected: string | undefined }
  | { type: 'steerSettled'; turnId: string; ok: boolean }
  | { type: 'requestStop' }
  | { type: 'requestGoal'; status: 'active' | 'paused'; token: number }
  | { type: 'readOk'; status: ThreadStatusType; head?: { id: string; status: TurnStatus } }
  | { type: 'readFailed' }
  | { type: 'startOk'; token: number; turnId: string }
  | { type: 'compactOk'; token: number }
  | { type: 'startMalformed'; token: number }
  | { type: 'startRefused'; token: number }
  | { type: 'goalSetOk'; token: number }
  | { type: 'goalSetRefused'; token: number }
  | { type: 'interruptRefused'; turnId: string }
  | { type: 'turnStarted'; id: string }
  | { type: 'turnCompleted'; id: string; status: TurnStatus }
  | { type: 'goalUpdated'; status: 'active' | 'off' }
  | { type: 'fatal'; reason: 'timeout' | 'closed' }

export type GateEffect =
  | { type: 'persist'; record: GateRecord }
  | { type: 'sendRead'; purpose: 'verify' | 'preflight' }
  | { type: 'sendTurnStart'; token: number; role: Role }
  | { type: 'sendCompact'; token: number }
  | { type: 'sendGoalSet'; status: 'active' | 'paused'; token: number }
  | { type: 'sendInterrupt'; turnId: string }
  | { type: 'bound'; token: number; turnId: string }
  | { type: 'settle'; token: number; status: ResultStatus }
  | { type: 'refuse'; token: number; reason: RefuseReason }
  | { type: 'observedResult'; turnId: string; source: Source; status: ResultStatus }
  | { type: 'goalResult'; token: number; ok: boolean; reason?: RefuseReason }
  | { type: 'steer'; admitted: boolean }
  | { type: 'goalChanged'; active: boolean }
  | { type: 'admissible' }
  | { type: 'scheduleVerify'; now: boolean }
  | { type: 'warn'; code: string }
  | { type: 'alertOwner'; code: string }
  | { type: 'closeConnection' }

const MAX_SEEN = 32

/** A gate for a thread: `idle` for a thread the bridge just started or forked, `unverified` for a resumed one. */
export function initialGate(thread: string, phase: 'idle' | 'unverified', turn?: GateRecord['turn']): GateState {
  return {
    thread, phase, goal: 'off',
    ...(turn ? { turn: { role: turn.role, source: turn.source, ...(turn.id ? { id: turn.id } : {}), stop: false, steers: 0 } } : {}),
    seen: turn?.id ? [turn.id] : [], seenAtSend: [], early: {}, earlyStarted: [],
    goalByBridge: false, lastOwnerTurnSteered: false, verifyFailures: 0, alerted: [],
  }
}

export function isBusy(state: GateState): boolean {
  return state.phase !== 'idle' || state.goalInFlight !== undefined
}

/**
 * The main thread's role as the thread-role endpoint reports it: anything not proven an owner turn is an agent's.
 * Both roles may use tools (thread-role.ts); the bridge's own owner-only actions follow the turn's role.
 */
export function hookRole(state: GateState): 'owner' | 'agent' {
  if (state.phase === 'unverified' || state.phase === 'verifying' || state.phase === 'closed') return 'agent'
  const turn = state.turn
  if (turn && (turn.role !== 'owner' || turn.collision)) return 'agent'
  return 'owner'
}

/** The only turn a steer may target: a running owner turn the owner did not stop, never a compaction. */
export function steerTarget(state: GateState): string | undefined {
  const turn = state.turn
  if (state.phase !== 'running' || !turn?.id || turn.role !== 'owner' || turn.stop || turn.collision ||
      turn.source === 'compact') return undefined
  return turn.id
}

/** /new, fork, archive and resume replace the main thread only while nothing runs on it (T40). */
export function canReplace(state: GateState | undefined): boolean {
  return !state || ((state.phase === 'idle' || state.phase === 'unverified' || state.phase === 'closed') &&
    !state.turn && state.goalInFlight === undefined)
}

export function gateRecord(state: GateState): GateRecord {
  const turn = state.turn
  return {
    v: 1, thread: state.thread,
    ...(turn ? { turn: { role: turn.collision ? 'untrusted' : turn.role, source: turn.source, ...(turn.id ? { id: turn.id } : {}) } } : {}),
  }
}

function resultStatus(status: TurnStatus | 'started'): ResultStatus {
  return status === 'completed' || status === 'interrupted' ? status : 'failed'
}

function clone(state: GateState): GateState {
  return {
    ...state,
    ...(state.turn ? { turn: { ...state.turn } } : {}),
    seen: [...state.seen], seenAtSend: [...state.seenAtSend], early: { ...state.early },
    earlyStarted: [...state.earlyStarted], alerted: [...state.alerted],
  }
}

export function reduce(previous: GateState, event: GateEvent): { state: GateState; effects: GateEffect[] } {
  const s = clone(previous)
  const fx: GateEffect[] = []
  const done = () => ({ state: s, effects: fx })

  const persist = () => { fx.push({ type: 'persist', record: gateRecord(s) }) }
  const clearEarly = () => { s.early = {}; s.earlyStarted = [] }
  const earlyStart = (id: string) => {
    s.early[id] ??= 'started'
    if (!s.earlyStarted.includes(id)) s.earlyStarted.push(id)
  }
  const remember = (id: string) => {
    if (s.seen.includes(id)) return
    s.seen.push(id)
    if (s.seen.length > MAX_SEEN) s.seen.splice(0, s.seen.length - MAX_SEEN)
  }
  const alertOnce = (code: string) => {
    if (s.alerted.includes(code)) return
    s.alerted.push(code)
    fx.push({ type: 'alertOwner', code })
  }
  // Every entry into idle goes through here: a goal set still in flight keeps its phase, and only a goal-free
  // idle thread admits the queue.
  const enterIdle = () => {
    if (s.goalInFlight !== undefined) { s.phase = 'goal-setting'; return }
    s.phase = 'idle'
    if (s.goal === 'off') fx.push({ type: 'admissible' })
  }
  // The matching completion of the current turn (T15, T16).
  const finishTurn = (status: TurnStatus | 'started') => {
    const turn = s.turn
    if (!turn) return
    const untrusted = turn.role === 'untrusted' || !!turn.collision
    const result = turn.collision ? 'interrupted' : resultStatus(status)
    if (turn.token !== undefined) fx.push({ type: 'settle', token: turn.token, status: result })
    else if (turn.id) fx.push({ type: 'observedResult', turnId: turn.id, source: turn.source, status: result })
    s.lastOwnerTurnSteered = !untrusted && turn.steers > 0
    delete s.turn
    clearEarly()
    persist()
    enterIdle()
  }
  // A turn that ended while the bridge could not see its completion (verified idle, T02/T03).
  const dropTurn = () => {
    const turn = s.turn
    if (!turn) return
    if (turn.token !== undefined) fx.push({ type: 'settle', token: turn.token, status: turn.stop ? 'interrupted' : 'failed' })
    s.lastOwnerTurnSteered = false
    delete s.turn
  }
  const refuseReason = (): RefuseReason => {
    if (s.phase === 'closed') return 'closed'
    if (s.phase === 'unverified' || s.phase === 'verifying') return 'unverified'
    if (s.phase === 'goal-setting' || s.goalInFlight !== undefined) return 'transition'
    if (s.phase !== 'idle') return 'busy'
    return 'goal'
  }
  const verifyFailed = () => {
    s.phase = 'unverified'
    s.verifyFailures += 1
    fx.push({ type: 'warn', code: 'verify-failed' })
    fx.push({ type: 'scheduleVerify', now: false })
    if (s.verifyFailures >= 3) alertOnce('thread-unverified')
  }
  // Turn ids that started after the current start was sent: the only ones that may be that start's own turn.
  // A completion without its turn/started is never evidence (an unrelated turn's end, review thread-gate.ts:444).
  const newSinceSend = () => Object.keys(s.early).filter(id => s.earlyStarted.includes(id) && !s.seenAtSend.includes(id))
  // T10 / T11 / T29: the start's own turn is bound.
  const bindStarted = (id: string) => {
    const turn = s.turn!
    turn.id = id
    delete turn.noId
    remember(id)
    const early = s.early[id]
    clearEarly()
    if (turn.token !== undefined) fx.push({ type: 'bound', token: turn.token, turnId: id })
    if (early && early !== 'started') {
      finishTurn(early)
      return
    }
    s.phase = 'running'
    persist()
    if (turn.stop) fx.push({ type: 'sendInterrupt', turnId: id })
  }
  // T25 / T26 / T27: a turn the bridge did not start.
  const bindObserved = (id: string) => {
    let role: Role = 'untrusted'
    let source: Source = 'unknown'
    // Only a goal the bridge set for the owner (/goal) makes Codex's continuation the owner's: a goal a foreign
    // turn's tools created or re-set has no owner provenance (goalByBridge).
    if ((s.goal === 'active' && s.goalByBridge) || s.phase === 'goal-setting') {
      role = 'owner'
      source = 'goal'
    } else if (s.phase === 'idle' && s.lastOwnerTurnSteered) {
      role = 'owner'
      source = 'pending-input'
      s.lastOwnerTurnSteered = false
    } else {
      fx.push({ type: 'warn', code: 'unexpected-turn' })
    }
    s.turn = { role, source, id, stop: false, steers: 0 }
    remember(id)
    s.phase = 'running'
    persist()
  }

  if (s.phase === 'closed') {
    if (event.type === 'requestStart' || event.type === 'requestCompact') {
      fx.push({ type: 'refuse', token: event.token, reason: 'closed' })
    } else if (event.type === 'requestGoal') {
      fx.push({ type: 'goalResult', token: event.token, ok: false, reason: 'closed' })
    } else if (event.type === 'requestSteer') {
      fx.push({ type: 'steer', admitted: false })
    }
    return done()
  }

  switch (event.type) {
    case 'connect':
    case 'retryVerify': {
      if (s.phase !== 'unverified') return done()
      s.phase = 'verifying'
      fx.push({ type: 'sendRead', purpose: 'verify' })
      return done()
    }
    case 'readOk':
    case 'readFailed': {
      const idle = event.type === 'readOk' && (event.status === 'idle' || event.status === 'notLoaded')
      if (s.phase === 'verifying') {
        if (idle) {
          s.verifyFailures = 0
          // A start without an id whose one fresh turn already ended (seen during the read): that turn was its own.
          const fresh = s.turn?.noId ? newSinceSend() : []
          const ended = fresh.length === 1 ? s.early[fresh[0]!] : undefined
          if (ended && ended !== 'started') {
            bindStarted(fresh[0]!)
            return done()
          }
          // T02 / T03: Codex reports no running turn; a turn the gate still knew is over.
          dropTurn()
          clearEarly()
          persist()
          enterIdle()
          return done()
        }
        const head = event.type === 'readOk' && event.status === 'active' ? event.head : undefined
        if (!head || head.status !== 'inProgress') {
          verifyFailed()
          return done()
        }
        s.verifyFailures = 0
        const current = s.turn
        if (current?.noId) {
          // A start accepted without an id (T13): the head is its turn only when it is the one turn seen starting
          // after the send. Any other head is tracked on its own; the request ends as failed (never re-sent).
          // bindStarted reads (and then clears) `early`: a completion seen during the read settles the start at once.
          const fresh = newSinceSend()
          if (fresh.length === 1 && fresh[0] === head.id) {
            bindStarted(head.id)
            return done()
          }
          clearEarly()
          dropTurn()
          fx.push({ type: 'warn', code: 'unbound-start' })
        }
        // T04: bind the running turn; a role the record or this process knows wins, anything else is untrusted.
        const known = s.turn && (!s.turn.id || s.turn.id === head.id) ? s.turn : undefined
        if (s.turn && !known) dropTurn()
        let role: Role = 'untrusted'
        let source: Source = 'unknown'
        if (known) {
          role = known.collision ? 'untrusted' : known.role
          source = known.source
        } else if (s.goal === 'active' && s.goalByBridge) {
          role = 'owner'
          source = 'goal'
        } else if (s.goal === 'off' && s.lastOwnerTurnSteered) {
          role = 'owner'
          source = 'pending-input'
        }
        const token = known?.token
        const stop = known?.stop ?? false
        s.turn = {
          role, source, id: head.id, stop, steers: 0,
          ...(token !== undefined ? { token } : {}),
          ...(known?.collision ? { collision: true as const } : {}),
        }
        remember(head.id)
        s.phase = 'running'
        persist()
        if (token !== undefined && !known?.id) fx.push({ type: 'bound', token, turnId: head.id })
        if (stop) fx.push({ type: 'sendInterrupt', turnId: head.id })
        return done()
      }
      if (s.phase === 'preflight') {
        const turn = s.turn!
        if (idle && Object.keys(s.early).length === 0) {
          if (turn.stop) {
            // T32: stopped before anything was sent.
            fx.push({ type: 'refuse', token: turn.token!, reason: 'stopped' })
            delete s.turn
            enterIdle()
            return done()
          }
          // T08: the record first (write-ahead), then the start.
          s.seenAtSend = [...s.seen]
          s.phase = 'starting'
          persist()
          if (turn.source === 'compact') fx.push({ type: 'sendCompact', token: turn.token! })
          else fx.push({ type: 'sendTurnStart', token: turn.token!, role: turn.role })
          return done()
        }
        // T09: a turn runs (or ran during the read): nothing is sent; verify again at once.
        fx.push({ type: 'refuse', token: turn.token!, reason: 'thread-not-idle' })
        delete s.turn
        clearEarly()
        s.phase = 'unverified'
        fx.push({ type: 'scheduleVerify', now: true })
        return done()
      }
      return done()
    }
    case 'requestStart':
    case 'requestCompact': {
      const compact = event.type === 'requestCompact'
      if (s.phase !== 'idle' || s.goal === 'active' || s.goalInFlight !== undefined) {
        fx.push({ type: 'refuse', token: event.token, reason: refuseReason() })
        return done()
      }
      // T07 / T29: read the thread before anything is sent.
      s.turn = compact
        ? { role: 'owner', source: 'compact', token: event.token, stop: false, steers: 0 }
        : { role: event.role, source: event.source, token: event.token, stop: false, steers: 0 }
      clearEarly()
      s.phase = 'preflight'
      fx.push({ type: 'sendRead', purpose: 'preflight' })
      return done()
    }
    case 'startOk': {
      const turn = s.turn
      if (s.phase !== 'starting' || !turn || turn.token !== event.token || turn.id || turn.source === 'compact') return done()
      const id = event.turnId
      if (s.seenAtSend.includes(id)) {
        // T12: the input was steered into a turn that already ran (F2): it is nobody's owner turn now.
        turn.id = id
        turn.role = 'untrusted'
        turn.collision = true
        clearEarly()
        s.phase = 'running'
        persist()
        fx.push({ type: 'sendInterrupt', turnId: id })
        alertOnce('turn-collision')
        return done()
      }
      bindStarted(id)
      return done()
    }
    case 'compactOk': {
      const turn = s.turn
      if (s.phase !== 'starting' || !turn || turn.token !== event.token || turn.source !== 'compact' || turn.id) return done()
      turn.compactAcked = true
      // The compaction turn's own turn/started may precede the `{}` response: one new id seen meanwhile is it.
      const candidates = newSinceSend()
      if (candidates.length === 1) bindStarted(candidates[0]!)
      else if (candidates.length > 1) {
        // More than one new turn: no guessing; Codex's own read decides, as for a start without an id (T13).
        turn.noId = true
        s.phase = 'verifying'
        fx.push({ type: 'sendRead', purpose: 'verify' })
      }
      return done()
    }
    case 'startMalformed': {
      // T13: a turn may run with an id we do not have. The one turn seen starting after the send is it; otherwise
      // Codex's own read decides, and only such a turn may become this start's.
      const turn = s.turn
      if (s.phase !== 'starting' || !turn || turn.token !== event.token) return done()
      const candidates = newSinceSend()
      if (candidates.length === 1) {
        bindStarted(candidates[0]!)
        return done()
      }
      turn.noId = true
      s.phase = 'verifying'
      fx.push({ type: 'sendRead', purpose: 'verify' })
      return done()
    }
    case 'startRefused': {
      // T14
      const turn = s.turn
      if (s.phase !== 'starting' || !turn || turn.token !== event.token) return done()
      fx.push({ type: 'settle', token: event.token, status: 'failed' })
      delete s.turn
      clearEarly()
      persist()
      enterIdle()
      return done()
    }
    case 'requestGoal': {
      if (event.status === 'paused') {
        // T24: pausing is never held.
        fx.push({ type: 'sendGoalSet', status: 'paused', token: event.token })
        return done()
      }
      if (s.phase !== 'idle' || s.turn || s.goalInFlight !== undefined) {
        fx.push({ type: 'goalResult', token: event.token, ok: false, reason: refuseReason() })
        return done()
      }
      // T21: thread/goal/set (active) goes out at once; its turns run with the thread's (the owner's) mode.
      s.goalInFlight = event.token
      s.phase = 'goal-setting'
      fx.push({ type: 'sendGoalSet', status: 'active', token: event.token })
      return done()
    }
    case 'goalSetOk':
    case 'goalSetRefused': {
      const ok = event.type === 'goalSetOk'
      if (s.goalInFlight !== event.token) {
        // A pause (T24): a successful pause turns the hold off at once; the notification confirms it later.
        fx.push({ type: 'goalResult', token: event.token, ok })
        if (ok && s.goal === 'active') {
          s.goal = 'off'
          s.goalByBridge = false
          fx.push({ type: 'goalChanged', active: false })
          if (s.phase === 'idle') fx.push({ type: 'admissible' })
        }
        return done()
      }
      delete s.goalInFlight
      fx.push({ type: 'goalResult', token: event.token, ok })
      if (ok) {
        // T23
        if (s.goal !== 'active') fx.push({ type: 'goalChanged', active: true })
        s.goal = 'active'
        s.goalByBridge = true
        if (s.phase === 'goal-setting') s.phase = 'idle'
        return done()
      }
      if (s.phase === 'goal-setting') {
        enterIdle()
        return done()
      }
      // T25b refused: the turn bound as the goal's first turn has no goal behind it.
      const turn = s.turn
      if (s.phase === 'running' && turn?.id && turn.source === 'goal' && turn.token === undefined) {
        turn.role = 'untrusted'
        turn.source = 'unknown'
        persist()
        fx.push({ type: 'sendInterrupt', turnId: turn.id })
      }
      return done()
    }
    case 'interruptRefused': {
      // T31: Codex says this turn does not run: verify instead of releasing it.
      if (s.phase !== 'running' || s.turn?.id !== event.turnId) return done()
      s.phase = 'verifying'
      fx.push({ type: 'sendRead', purpose: 'verify' })
      return done()
    }
    case 'turnStarted': {
      const id = event.id
      if (s.turn?.id === id) return done()
      if (s.phase === 'preflight') {
        // T28: never binds; it was there before the send.
        earlyStart(id)
        remember(id)
        return done()
      }
      if (s.phase === 'starting') {
        if (s.turn?.compactAcked && !s.seenAtSend.includes(id)) {
          bindStarted(id)
          return done()
        }
        earlyStart(id)
        return done()
      }
      if ((s.phase === 'verifying' || s.phase === 'unverified') && s.turn?.noId) {
        // Kept for the verify read (also one retried after a failed read): it may name this turn as the head.
        earlyStart(id)
        return done()
      }
      if (s.phase === 'idle' || s.phase === 'goal-setting') {
        bindObserved(id)
        return done()
      }
      remember(id)
      return done()
    }
    case 'turnCompleted': {
      if (s.turn?.id === event.id && (s.phase === 'running' || s.phase === 'verifying')) {
        finishTurn(event.status)
        return done()
      }
      // T17: another turn's completion changes nothing; while starting it is kept for T11.
      if ((s.phase === 'preflight' || s.phase === 'starting' ||
           ((s.phase === 'verifying' || s.phase === 'unverified') && s.turn?.noId)) &&
          s.turn?.id !== event.id) {
        s.early[event.id] = resultStatus(event.status)
        if (s.phase === 'starting' && s.turn?.compactAcked && !s.seenAtSend.includes(event.id)) bindStarted(event.id)
      }
      return done()
    }
    case 'requestStop': {
      const turn = s.turn
      if (!turn) return done()
      turn.stop = true
      if (s.phase === 'running' && turn.id) fx.push({ type: 'sendInterrupt', turnId: turn.id })
      return done()
    }
    case 'requestSteer': {
      const target = steerTarget(s)
      if (event.expected !== undefined && event.expected === target) {
        s.turn!.steers += 1
        fx.push({ type: 'steer', admitted: true })
      } else {
        fx.push({ type: 'steer', admitted: false })
      }
      return done()
    }
    case 'steerSettled': {
      if (!event.ok && s.turn?.id === event.turnId && s.turn.steers > 0) s.turn.steers -= 1
      return done()
    }
    case 'goalUpdated': {
      // T36: Codex's own statement of the goal.
      const before = s.goal
      s.goal = event.status
      if (event.status === 'off') s.goalByBridge = false
      // A goal set or replaced while a foreign turn runs is that turn's work, not the owner's /goal.
      const turn = s.turn
      if (event.status === 'active' && s.goalInFlight === undefined && turn && (turn.role !== 'owner' || turn.collision)) {
        s.goalByBridge = false
      }
      if (before !== s.goal) fx.push({ type: 'goalChanged', active: s.goal === 'active' })
      if (before === 'active' && s.goal === 'off' && s.phase === 'idle') fx.push({ type: 'admissible' })
      return done()
    }
    case 'fatal': {
      // T38 / T39: the process exits; the record keeps whatever it said.
      s.phase = 'closed'
      fx.push({ type: 'closeConnection' })
      return done()
    }
  }
}
