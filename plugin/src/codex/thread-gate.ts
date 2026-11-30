// ThreadGate: one explicit state machine per Codex main thread (docs/design/turn-roles.md, section 3).
//
// It owns the role of the turn on the thread, the sandbox/approval mode Codex holds for it, the one mode
// transition that may be in flight (the restore), the /goal hold, steer admission, and the answers "not now"
// (refuse) and "now" (admissible) for queued turns. It is a pure reducer: (state, event) -> (state, effects).
// No timers, no I/O, no await; CodexSession executes the effects and feeds RPC outcomes and notifications back.
//
// The restricted mode of an untrusted turn is released on exactly two paths: its own matching turn/completed
// (T16, then a restore) and a thread Codex itself reports idle (T02/T03). No exception and no local timer of the
// bridge changes the phase, the role or the mode.

export type Role = 'owner' | 'untrusted'
export type Source = 'owner' | 'forward' | 'webhook' | 'wake' | 'goal' | 'compact' | 'pending-input' | 'unknown'
export type Mode = 'owner' | 'restricted' | 'unknown'
export type Phase =
  | 'unverified'
  | 'verifying'
  | 'idle'
  | 'preflight'
  | 'starting'
  | 'running'
  | 'restoring'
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
}

export interface GateState {
  thread: string
  phase: Phase
  mode: Mode
  goal: 'off' | 'active'
  turn?: GateTurn
  /** Turn ids bound or observed on this thread, newest last, at most 32. */
  seen: string[]
  /** `seen` as it was when the current turn/start was sent (T12). */
  seenAtSend: string[]
  /** Events of unbound turn ids while preflight/starting. */
  early: Record<string, 'started' | ResultStatus>
  restoreRefused: boolean
  restoreInFlight: boolean
  /** /goal (active) waiting for the restore (T22). */
  pendingGoal?: number
  /** thread/goal/set (active) in flight. */
  goalInFlight?: number
  goalByBridge: boolean
  /** The active goal turned active during or right after an untrusted turn (T41) and is not the owner's. */
  goalTainted: boolean
  lastTurnRole?: Role
  lastOwnerTurnSteered: boolean
  verifyFailures: number
  alerted: string[]
}

export interface GateRecord {
  v: 1
  thread: string
  mode: Mode
  turn?: { role: Role; source: Source; id?: string }
}

export type GateEvent =
  | { type: 'connect'; mode: Mode }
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
  | { type: 'restoreOk' }
  | { type: 'restoreRefused' }
  | { type: 'goalSetOk'; token: number }
  | { type: 'goalSetRefused'; token: number }
  | { type: 'interruptRefused'; turnId: string }
  | { type: 'turnStarted'; id: string }
  | { type: 'turnCompleted'; id: string; status: TurnStatus }
  | { type: 'settingsUpdated'; mode: Mode }
  | { type: 'goalUpdated'; status: 'active' | 'off' }
  | { type: 'fatal'; reason: 'timeout' | 'closed' }

export type GateEffect =
  | { type: 'persist'; record: GateRecord }
  | { type: 'sendRead'; purpose: 'verify' | 'preflight' }
  | { type: 'sendTurnStart'; token: number; role: Role }
  | { type: 'sendCompact'; token: number }
  | { type: 'sendRestore' }
  | { type: 'sendGoalSet'; status: 'active' | 'paused'; token?: number }
  | { type: 'sendInterrupt'; turnId: string }
  | { type: 'bound'; token: number; turnId: string }
  | { type: 'settle'; token: number; status: ResultStatus }
  | { type: 'refuse'; token: number; reason: RefuseReason }
  | { type: 'observedResult'; turnId: string; source: Source; status: ResultStatus }
  | { type: 'goalResult'; token: number; ok: boolean; reason?: string }
  | { type: 'steer'; admitted: boolean }
  | { type: 'goalChanged'; active: boolean }
  | { type: 'admissible' }
  | { type: 'scheduleVerify'; now: boolean }
  | { type: 'warn'; code: string }
  | { type: 'alertOwner'; code: string }
  | { type: 'closeConnection' }

const MAX_SEEN = 32

/** A gate for a thread: `idle` for a thread the bridge just started or forked, `unverified` for a resumed one. */
export function initialGate(thread: string, phase: 'idle' | 'unverified', mode: Mode,
  turn?: GateRecord['turn']): GateState {
  return {
    thread, phase, mode, goal: 'off',
    ...(turn ? { turn: { role: turn.role, source: turn.source, ...(turn.id ? { id: turn.id } : {}), stop: false, steers: 0 } } : {}),
    seen: turn?.id ? [turn.id] : [], seenAtSend: [], early: {},
    restoreRefused: false, restoreInFlight: false, goalByBridge: false, goalTainted: false, lastOwnerTurnSteered: false,
    verifyFailures: 0, alerted: [],
  }
}

export function isBusy(state: GateState): boolean {
  return state.phase !== 'idle' || state.goalInFlight !== undefined || state.restoreInFlight
}

/** What the permission hook is told for the main thread: anything not proven owner is an agent's. */
export function hookRole(state: GateState): 'owner' | 'agent' {
  if (state.phase === 'unverified' || state.phase === 'verifying' || state.phase === 'closed') return 'agent'
  if (state.mode !== 'owner' || state.restoreInFlight) return 'agent'
  const turn = state.turn
  if (turn && (turn.role !== 'owner' || turn.collision)) return 'agent'
  return 'owner'
}

/** The bound turn's role, a collision counting as untrusted. */
export function turnRole(state: GateState, turnId: string): Role | undefined {
  const turn = state.turn
  if (!turn?.id || turn.id !== turnId) return undefined
  return turn.collision ? 'untrusted' : turn.role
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
    !state.turn && !state.restoreInFlight && state.goalInFlight === undefined)
}

export function gateRecord(state: GateState): GateRecord {
  const turn = state.turn
  return {
    v: 1, thread: state.thread, mode: state.mode,
    ...(turn ? { turn: { role: turn.collision ? 'untrusted' : turn.role, source: turn.source, ...(turn.id ? { id: turn.id } : {}) } } : {}),
  }
}

function resultStatus(status: TurnStatus | 'started'): ResultStatus {
  return status === 'completed' || status === 'interrupted' ? status : 'failed'
}

function modeOf(role: Role): Mode {
  return role === 'owner' ? 'owner' : 'restricted'
}

function clone(state: GateState): GateState {
  return {
    ...state,
    ...(state.turn ? { turn: { ...state.turn } } : {}),
    seen: [...state.seen], seenAtSend: [...state.seenAtSend], early: { ...state.early }, alerted: [...state.alerted],
  }
}

export function reduce(previous: GateState, event: GateEvent): { state: GateState; effects: GateEffect[] } {
  const s = clone(previous)
  const fx: GateEffect[] = []
  const done = () => ({ state: s, effects: fx })

  const persist = () => { fx.push({ type: 'persist', record: gateRecord(s) }) }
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
  const sendRestore = () => {
    if (s.restoreInFlight) return
    s.restoreInFlight = true
    fx.push({ type: 'sendRestore' })
  }
  // Every entry into idle goes through here: an idle thread that does not hold the owner mode restores first
  // (T20), an operation still in flight keeps its phase, and only a goal-free idle thread admits the queue.
  const enterIdle = () => {
    if (s.restoreInFlight) { s.phase = 'restoring'; return }
    if (s.goalInFlight !== undefined) { s.phase = 'goal-setting'; return }
    if (s.mode !== 'owner' && !s.restoreRefused) {
      s.phase = 'restoring'
      sendRestore()
      return
    }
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
    s.lastTurnRole = untrusted ? 'untrusted' : 'owner'
    s.lastOwnerTurnSteered = !untrusted && turn.steers > 0
    delete s.turn
    s.early = {}
    persist()
    if (untrusted) {
      s.phase = 'restoring'
      sendRestore()
    } else {
      enterIdle()
    }
  }
  // A turn that ended while the bridge could not see its completion (verified idle, T02/T03).
  const dropTurn = () => {
    const turn = s.turn
    if (!turn) return
    if (turn.token !== undefined) fx.push({ type: 'settle', token: turn.token, status: turn.stop ? 'interrupted' : 'failed' })
    s.lastTurnRole = turn.role === 'untrusted' || turn.collision ? 'untrusted' : 'owner'
    s.lastOwnerTurnSteered = false
    delete s.turn
  }
  const refuseReason = (): RefuseReason => {
    if (s.phase === 'closed') return 'closed'
    if (s.phase === 'unverified' || s.phase === 'verifying') return 'unverified'
    if (s.phase === 'restoring' || s.phase === 'goal-setting' || s.restoreInFlight || s.goalInFlight !== undefined) {
      return 'transition'
    }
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
  // T10 / T11 / T29: the start's own turn is bound.
  const bindStarted = (id: string) => {
    const turn = s.turn!
    turn.id = id
    s.mode = modeOf(turn.role)
    remember(id)
    const early = s.early[id]
    s.early = {}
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
    // A goal an untrusted turn created (T41) has no owner turns: its turn is stopped, whatever mode it got.
    const tainted = s.goalTainted && s.goal === 'active' && s.phase !== 'goal-setting'
    if (!tainted && s.mode === 'owner' && s.phase !== 'restoring' && (s.goal === 'active' || s.phase === 'goal-setting')) {
      role = 'owner'
      source = 'goal'
    } else if (!tainted && s.phase === 'idle' && s.goal === 'off' && s.mode === 'owner' && s.lastOwnerTurnSteered) {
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
    if (tainted) fx.push({ type: 'sendInterrupt', turnId: id })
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
    case 'connect': {
      if (s.phase !== 'unverified') return done()
      s.mode = event.mode
      s.phase = 'verifying'
      fx.push({ type: 'sendRead', purpose: 'verify' })
      return done()
    }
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
          // T02 / T03: Codex reports no running turn; a turn the gate still knew is over.
          s.verifyFailures = 0
          dropTurn()
          persist()
          enterIdle()
          return done()
        }
        const head = event.type === 'readOk' && event.status === 'active' ? event.head : undefined
        if (!head || head.status !== 'inProgress') {
          verifyFailed()
          return done()
        }
        // T04: bind the running turn; a role the record or this process knows wins, anything else is untrusted.
        s.verifyFailures = 0
        const known = s.turn && (!s.turn.id || s.turn.id === head.id) ? s.turn : undefined
        if (s.turn && !known) dropTurn()
        let role: Role = 'untrusted'
        let source: Source = 'unknown'
        if (known) {
          role = known.collision ? 'untrusted' : known.role
          source = known.source
        } else if (s.goal === 'active' && s.goalByBridge && s.mode === 'owner') {
          role = 'owner'
          source = 'goal'
        } else if (s.goal === 'off' && s.mode === 'owner' && s.lastOwnerTurnSteered) {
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
          // T08: the record first (write-ahead), then the start with the role's mode.
          s.seenAtSend = [...s.seen]
          s.phase = 'starting'
          if (turn.role === 'untrusted') s.mode = 'restricted'
          persist()
          if (turn.source === 'compact') fx.push({ type: 'sendCompact', token: turn.token! })
          else fx.push({ type: 'sendTurnStart', token: turn.token!, role: turn.role })
          return done()
        }
        // T09: a turn runs (or ran during the read): nothing is sent; verify again at once.
        fx.push({ type: 'refuse', token: turn.token!, reason: 'thread-not-idle' })
        delete s.turn
        s.early = {}
        s.phase = 'unverified'
        fx.push({ type: 'scheduleVerify', now: true })
        return done()
      }
      return done()
    }
    case 'requestStart':
    case 'requestCompact': {
      const compact = event.type === 'requestCompact'
      if (s.phase !== 'idle' || s.goal === 'active' || s.restoreInFlight || s.goalInFlight !== undefined ||
          (compact && s.mode !== 'owner')) {
        fx.push({ type: 'refuse', token: event.token, reason: compact && s.phase === 'idle' && s.goal === 'off' &&
          !s.restoreInFlight && s.goalInFlight === undefined ? 'transition' : refuseReason() })
        return done()
      }
      // T07 / T29: read the thread before anything is sent.
      s.turn = compact
        ? { role: 'owner', source: 'compact', token: event.token, stop: false, steers: 0 }
        : { role: event.role, source: event.source, token: event.token, stop: false, steers: 0 }
      s.early = {}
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
        s.mode = 'unknown'
        s.early = {}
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
      const candidates = Object.keys(s.early).filter(id => !s.seenAtSend.includes(id))
      if (candidates.length === 1) bindStarted(candidates[0]!)
      else if (candidates.length > 1) {
        // More than one new turn: no guessing; Codex's own read decides (T13's path, the role stays owner/compact).
        s.phase = 'verifying'
        fx.push({ type: 'sendRead', purpose: 'verify' })
      }
      return done()
    }
    case 'startMalformed': {
      // T13: a turn may run with an id we do not have; never a restore from here.
      const turn = s.turn
      if (s.phase !== 'starting' || !turn || turn.token !== event.token) return done()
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
      s.early = {}
      if (turn.role === 'untrusted') {
        // F3: the restricted settings may have been applied anyway.
        s.mode = 'unknown'
        persist()
        s.phase = 'restoring'
        sendRestore()
        return done()
      }
      persist()
      enterIdle()
      return done()
    }
    case 'restoreOk': {
      if (!s.restoreInFlight) return done()
      s.restoreInFlight = false
      s.restoreRefused = false
      if (s.turn) {
        // A turn Codex started while the restore was in flight (T27): it keeps its role, T16 restores again.
        return done()
      }
      s.mode = 'owner'
      persist()
      if (s.phase === 'restoring' && s.pendingGoal !== undefined) {
        // T18 -> T21: the goal waited for the owner mode.
        s.goalInFlight = s.pendingGoal
        delete s.pendingGoal
        s.phase = 'goal-setting'
        fx.push({ type: 'sendGoalSet', status: 'active', token: s.goalInFlight })
        return done()
      }
      if (s.phase === 'restoring') enterIdle()
      return done()
    }
    case 'restoreRefused': {
      // T19
      if (!s.restoreInFlight) return done()
      s.restoreInFlight = false
      s.restoreRefused = true
      fx.push({ type: 'warn', code: 'restore-refused' })
      alertOnce('restore-refused')
      if (s.pendingGoal !== undefined) {
        fx.push({ type: 'goalResult', token: s.pendingGoal, ok: false, reason: 'restore-refused' })
        delete s.pendingGoal
      }
      if (s.phase === 'restoring') enterIdle()
      return done()
    }
    case 'requestGoal': {
      if (event.status === 'paused') {
        // T24: pausing never widens anything and is never held. A /goal still waiting for its restore is the
        // owner's earlier word: the pause cancels it.
        if (s.pendingGoal !== undefined) {
          fx.push({ type: 'goalResult', token: s.pendingGoal, ok: false, reason: 'stopped' })
          delete s.pendingGoal
        }
        fx.push({ type: 'sendGoalSet', status: 'paused', token: event.token })
        return done()
      }
      if (s.phase !== 'idle' || s.turn || s.restoreInFlight || s.goalInFlight !== undefined || s.pendingGoal !== undefined) {
        fx.push({ type: 'goalResult', token: event.token, ok: false, reason: refuseReason() })
        return done()
      }
      // T22 (also for a thread in owner mode, see the deviation note in turn-roles.md 3.4): the owner mode is
      // put back first, then the goal is set.
      s.pendingGoal = event.token
      s.restoreRefused = false
      s.phase = 'restoring'
      sendRestore()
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
          s.goalTainted = false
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
        s.goalTainted = false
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
        s.early[id] ??= 'started'
        remember(id)
        return done()
      }
      if (s.phase === 'starting') {
        if (s.turn?.compactAcked && !s.seenAtSend.includes(id)) {
          bindStarted(id)
          return done()
        }
        s.early[id] ??= 'started'
        return done()
      }
      if (s.phase === 'idle' || s.phase === 'restoring' || s.phase === 'goal-setting') {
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
      if ((s.phase === 'preflight' || s.phase === 'starting') && s.turn?.id !== event.id) {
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
    case 'settingsUpdated': {
      // T37: Codex's own statement of the thread settings.
      const turn = s.turn
      if (turn?.id && (turn.role === 'untrusted' || turn.collision)) {
        if (event.mode !== 'restricted') {
          // Never recorded as owner while an untrusted turn runs: T16 restores after it.
          s.mode = 'unknown'
          persist()
          fx.push({ type: 'sendInterrupt', turnId: turn.id })
          alertOnce('mode-drift')
        }
        return done()
      }
      if (s.phase === 'idle' && event.mode !== 'owner') {
        s.mode = event.mode
        persist()
        enterIdle()
        return done()
      }
      if (!s.restoreInFlight && s.phase !== 'starting') {
        s.mode = event.mode
        persist()
      }
      return done()
    }
    case 'goalUpdated': {
      // The turn that may have created it: the current one when there is one, else the last one that ran.
      const untrustedSource = s.turn ? s.turn.role === 'untrusted' || !!s.turn.collision : s.lastTurnRole === 'untrusted'
      if (event.status === 'active' && s.goalInFlight === undefined && !s.goalByBridge && untrustedSource) {
        // T41: a goal the model created during or right after an untrusted turn would continue with the owner mode.
        // It stays tainted (its turns are stopped, T25 never binds them as the owner's) until it is off or the
        // owner sets a goal himself, also when this pause is refused.
        if (s.goal !== 'active') fx.push({ type: 'goalChanged', active: true })
        s.goal = 'active'
        s.goalTainted = true
        fx.push({ type: 'sendGoalSet', status: 'paused' })
        alertOnce('goal-from-untrusted-turn')
        return done()
      }
      // T36
      const before = s.goal
      s.goal = event.status
      if (event.status === 'off') {
        s.goalByBridge = false
        s.goalTainted = false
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
