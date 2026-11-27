# Brain M5: one origin carrier, one thread-registration point

Status: design only, no product code. Written against head `e647569`.
Scope: the bridge (`plugin/src/codex/*`, `plugin/src/safety/outbox.ts`). `codex-brain/src/contract.ts`,
the PreToolUse launcher, its TOML, `AGENTS.md` and `/etc/codex` are not touched by anything below.

Labels: **[V]** read in the code at `e647569`; **[I]** inferred or a design choice of this note.
Line numbers are from `e647569`; locate by symbol when coding.

---

## 1. Why per-path patches do not converge

"Whose words / whose turn is this" is answered today by four unrelated carriers, and every sink
re-derives the answer from whichever one happens to be in reach [V]:

| carrier | where it lives | what it knows | what it loses |
|---|---|---|---|
| `Provenance` (`owner` / `agent`) | inbox `origins`, per message id (`inbox.ts:29`, `provenance.ts:20`) | who sent the Telegram message | an owner forward or pasted quote is `owner` |
| `BrainClassification {origin, inputKind, isolate}` | a local in `startNext` (`server.ts:2589`); `brainInput` drops `isolate` (`server.ts:957`) | foreign text, isolation | never persisted: recovery, the outbox and question detection cannot see it |
| session role (`owner` / `side` / `guest`) | Brain registry, written as a side effect of an intercepted RPC that happens to run inside an `AsyncLocalStorage` execution (`brain-bridge.ts:531-583`) | which thread is the owner's | any RPC issued outside an execution |
| `QuestionOrigin {thread, role}` | question cards only (`questions.ts:17`) | the asking thread | text questions detected in a reply have none (`server.ts:1024-1029`) |

The sinks that act for the owner or write owner memory are: `leases.recordQuestion`,
`brain.openQuestions`, `rememberBlocker` → `controls.setPendingOwnerTask`, `extractAttachments`,
lease completion, automatic continuation, bridge restart, the turn permit, the journal origin, plan
export and the compaction handoff. Each has its own guard or none. A new path (recovery, outbox,
goal restore) meets a sink with a different carrier in reach, and the review finds it.

The fix is not another guard. It is (a) one value created once at classification and required, by
type, at every sink, and (b) one function through which a thread becomes the owner's main thread.

---

## 2. Findings resolved against the code

| id | verdict | evidence |
|---|---|---|
| A1 | **confirmed, and wider than reported** | `brain-bridge.ts:535` registers an unregistered thread only when `execution?.role === 'owner'`. `previousTurnIdle` (`session.ts:219`), `goal()` → `attachGoalThread` → `getThread` → `openThread` (`session.ts:272,233,615`) and `/cc resume` (`server.ts:1550` → `session.ts:308`) all resume outside an execution; `saveThread` then clears `needsResume` (`session.ts:674`), so no later owner turn sends `thread/resume`. `isOwner` stays false; `turnStarting` downgrades `owner-direct` to `agent` (`brain-bridge.ts:343-344`). |
| N2 (new, same class) | **confirmed** | `codex.fork()` at `server.ts:1364` (paused goal → new main thread) and `codex.openArchive()` at `server.ts:1519` run outside any `brain.execution`. `thread/fork` registers `execution?.role ?? 'guest'` (`brain-bridge.ts:581`), `thread/start` likewise (`:544`). The new **main** thread is registered as `guest`. The A1 upgrade cannot repair it: it fires only when the registry has no entry (`:537`). |
| A2 | **each review is half right** | The relay admits `thread/turns/list` only for a thread in `opened` (`codex-root-relay.py:448-455`); after a restart only main was resumed, so the side lookup is denied. `recoveredTurn` turns the denial into `[]` (`inbox.ts:334`), `savedTurnAnswer(undefined)` is `undefined` (`goal-delivery.ts:46-48`), so the `else` branch sends the notice «После перезапуска не удалось восстановить результат…» (`server.ts:2864`) **and** `inbox.finish` clears the record (`:2866`). So: the owner is told (as one review said), and the completed answer is dropped and its record cleared (as the other said). Additionally nothing marks the Brain exchange failed: it stays `started`. |
| A3 | **confirmed, also for side and agent replies** | `sendFinalText` runs `detectOpenQuestion` on any text (`server.ts:1024`) and `recordQuestion` writes `questionStore.set` without `origin` plus `leases.recordQuestion` (`:1027-1029`); `syncBrainQuestions` treats a record without `origin` as the owner's (`:527`). Callers with a foreign text: isolated main turn via `deliverReply` (`:2370`), `/btw` side and agent side replies (`:2058`). The outbox repeats it on deferred delivery (`:1185-1189`); `OutboxItem` has no origin field (`outbox.ts:46-58`). |
| A4 | **confirmed for recovery** | `fromOwner = inbox.provenance(id).origin === 'owner'` (`server.ts:2837`, `:2470`) is transport provenance; an isolated owner forward is `owner`. Recovery then uses `active.work`, `rememberBlocker`, lease completion, `extractAttachments`. |
| N1 (new) | **confirmed: the live path has the same hole as A4** | In `startNext` an isolated turn still gets `turnIntent(sender, …)` with owner provenance (`:2595`), `inbox.start` with `work` (`:2606`), `rememberBlocker` (`:2713`), `extractAttachments` (`:2718`), restart and continuation handling (`:2710-2716`). None of these lines tests `isolate`. A pasted block quote is part of `first.text`, so `directOwnerTask` (`continuation.ts:76`) can store foreign text as the pending owner objective on the main thread. |
| A5 delta | confirmed | `snapshot.delta` advances `delta_seen` when read (`builder.ts:176`); the bridge reads it before `turn/start` is accepted (`brain-bridge.ts:608`). |
| A5 album | confirmed | `classifyBrainOrigin(first, …)` only (`server.ts:2589`); a later album item with a block quote or forward is not seen. |
| A5 media cue | confirmed | `decideWriteRight` never reads `permit.cue` (`gate.ts:28-38`); a caption turn gets a full write permit (`brain-bridge.ts:341,373`). |

Not a finding, checked: with Brain on, `runAgentTurn` calls `runSide` without `onStarted`
(`server.ts:2441`), so an agent turn never records a turn id and recovery always ends in the notice.

---

## 3. Design

### 3.1 `TurnOrigin`: created once, required everywhere

New file `plugin/src/codex/turn-origin.ts` (no Telegram calls, no Brain store access).

```ts
import type { BrainOrigin, InputKind } from '../../../codex-brain/src/contract.js'

declare const ownerBrand: unique symbol

interface OriginFields {
  readonly key: string            // Brain exchange key, `<scope>:<message_id>`
  readonly messageId: number
  readonly origin: BrainOrigin    // owner-direct | owner-forward | agent | continuation
  readonly inputKind: InputKind
  readonly isolate: boolean
  readonly role: 'owner' | 'side' | 'guest'
  readonly thread?: string        // bound by withTurn(); absent until Codex accepted the turn
  readonly turn?: string
}
/** The turn ran for the owner on his registered main thread. Only `ownerOrigin()` makes one. */
export interface OwnerTurnOrigin extends OriginFields { readonly role: 'owner'; readonly isolate: false; readonly [ownerBrand]: true }
export interface ForeignTurnOrigin extends OriginFields { readonly role: 'side' | 'guest' }
export type TurnOrigin = OwnerTurnOrigin | ForeignTurnOrigin

export function classifyTurn(messages: readonly Message[], owner: number, sender: Provenance,
  options: { brain: boolean; side?: boolean; confirmedVoice?: string; continuation?: boolean; key: string }): TurnOrigin
export function withTurn<T extends TurnOrigin>(origin: T, thread: string, turn: string): T   // new frozen copy
export function ownerOrigin(origin: TurnOrigin | undefined): OwnerTurnOrigin | undefined      // the only narrowing
export function bridgeOrigin(thread: string | null): ForeignTurnOrigin                        // bridge's own notices
export function goalOrigin(thread: string): TurnOrigin                                        // goal result of the main thread
export const StoredTurnOrigin: z.ZodType<...>                                                 // persisted form
export function parseTurnOrigin(value: unknown, messageId: number): TurnOrigin                // invalid or missing → guest/agent/isolate
```

Rules:

- **Role is derived, never passed.** `classifyTurn` is the only place that maps input to a role:
  `sender.origin === 'agent'` → `guest`; `options.side` → `side`; Brain on and `isolate` → `guest`;
  otherwise `owner`. With Brain off `isolate` is false, so pre-M5 behaviour is unchanged.
  `brain.execution(isolate ? 'guest' : 'owner', …)` (`server.ts:2638`, `:2679`, `:2041`, `:2437`)
  becomes `brain.execution(origin, …)`; the three ad-hoc role expressions disappear.
- **Albums (A5).** `classifyTurn` takes all messages, classifies each with the existing
  `classifyBrainOrigin` and keeps the least trusted result (agent > isolated forward > non-isolated
  `owner-forward` > `owner-direct`; `continuation` only if every item is one). `inputKind` is
  `forward` if any item is. The journaled owner text of an `owner-direct` album is the joined
  captions of its items, never text from `prepareInbound`.
- **The value is immutable.** Objects are frozen; `withTurn` returns a new one. No setter exists.
- **Persisted with every derived artifact**, always through `StoredTurnOrigin` / `parseTurnOrigin`:

  | artifact | field | today |
  |---|---|---|
  | inbox active record | `Active.origin` (`inbox.ts:22`), written by `inbox.start(id, origin, work)` | none |
  | inbox side job | `SideJob.origin` (`inbox.ts:25`) | none |
  | ready reply | reads `Active.origin`; `inbox.activeOrigin` merges `outcome.turnId` / `outcome.thread` | `provenance(id)` |
  | outbox entry | `OutboxItem.origin` (`outbox.ts:46`), required by `enqueue` | none |
  | text question | `OpenQuestionRecord.origin` (already `{thread, role}`; `StoredTurnOrigin` is a superset) | not set at `server.ts:1027`, `:1187` |
  | question card | `QuestionOrigin` becomes `StoredTurnOrigin` (`questions.ts:17`) | `{thread, role}` |
  | Brain ticket | unchanged contract type; the bridge keeps `origin.key === ticket.key` | – |

- **Reading an old record fails closed.** `parseTurnOrigin` on a missing or damaged value gives
  `guest` / `agent` / `isolate: true`. One exception, in the inbox constructor only: an active record
  written before this change, with owner provenance and no `outcome.thread`, is an owner main-thread
  turn (M5 never shipped, so such a record is a pre-M5 one); with `outcome.thread` it is `guest`.
  An outbox item without `origin` is delivered, and its question is treated as a foreign one.
- **`withoutOwnerMetadata` keys on the carrier.** `inbox.ts:72` strips `work` and files when
  `ownerOrigin(active.origin)` is undefined instead of when provenance is not `owner`. This closes
  A4 at load time, before any recovery code runs.

### 3.2 Owner effects: one module, typed entry

New file `plugin/src/codex/owner-effects.ts`. It is the only importer of the raw writers.

```ts
export function createOwnerEffects(deps: { leases; brain; controls; questionStore; log }) {
  return {
    recordQuestion(by: OwnerTurnOrigin, messageId: number, snippet: string): Promise<void>,   // leases.recordQuestion
    exportQuestions(by: OwnerTurnOrigin, questions: readonly string[]): void,                 // brain.openQuestions(by.thread, …)
    rememberBlocker(by: OwnerTurnOrigin, objective: string | undefined, report: string, epoch: number): void,
    attachments(by: OwnerTurnOrigin, text: string): { text: string; files: string[] },        // extractAttachments
    work(by: OwnerTurnOrigin, active: Active): Work | undefined,                              // continuation, lease, restart flags
  }
}
```

Every method's first parameter is `OwnerTurnOrigin`. A caller holding a `TurnOrigin` must write
`const by = ownerOrigin(origin); if (by) effects.…(by, …)`; passing a `TurnOrigin`, a `Provenance`
or nothing does not compile. There is no optional origin and no default anywhere on these paths.

Call-site changes in `server.ts`:

- `sendFinalText(text, { origin, containsFiles, replyTo, messageId, onSent, brainKey })`: `origin`
  is required. `recordQuestion` inside it always stores the reminder record **with** `origin`
  (`questionStore.set({… origin})`), and calls `effects.recordQuestion` only for an owner origin.
  The reminder itself stays for every origin: it is a chat UI feature, not owner memory.
- `syncBrainQuestions` exports the snippet only when `ownerOrigin(parseTurnOrigin(record.origin))`
  is defined. A record without `origin` is no longer the owner's (today: `!record.origin ||` at `:527`).
- `outbox.enqueue(chatId, text, opts, wait, { origin, question, brainKey })`; `onDeferredDelivery`
  (`:1175`) uses `item.origin` exactly like the direct path. One helper,
  `questionSeen(origin, messageId, question)`, is called from both, so they cannot diverge again.
- `turnIntent(origin, input)` replaces `turnIntent(sender, input)` (`provenance.ts:94`): anything
  but an owner origin gets `agentIntent`. This closes N1: no `taskText`, continuation, restart or
  lease completion for an isolated turn, live or recovered.
- `finishOrdinaryReply` (`:2470`) and recovery (`:2837`) replace `fromOwner` with
  `ownerOrigin(inbox.activeOrigin)`.
- Callers without a turn: goal outcome (`:1274`, `:1279`) passes `goalOrigin(thread)`; command
  replies and progress text (`:792`, `:1509`, `:1948`) pass `bridgeOrigin(codex.currentThread)`.
- Brain side: `turnStarted` mints the permit for `inputKind === 'media'` only when the caption has
  a memory cue (`ticketState` already holds `cue`; add `inputKind` to it). No contract change. [A5]
- Degraded delta: the text read from `snapshot.delta` is stored next to the prepared first-turn
  payload (`<session>.bridge.delta.json`) and removed only after `turn/start` is accepted; a
  rejected turn retries with the same bytes, the pattern `prepareFirstTurn` / `commitFirstTurn`
  already uses. No contract change. [A5]

### 3.3 How a new path cannot forget it

1. **Types.** Owner writers accept only `OwnerTurnOrigin`; `sendFinalText`, `outbox.enqueue`,
   `inbox.start`, `brain.execution`, `turnIntent` require a `TurnOrigin`. The brand has no public
   constructor besides `ownerOrigin`.
2. **A sink census test** (`plugin/tests/codex/owner-sinks.test.ts`): reads the source of
   `plugin/src/codex/*.ts` and fails when `leases.recordQuestion(`, `setPendingOwnerTask(`,
   `extractAttachments(`, `brain.openQuestions(` or `sessions.register(` appears outside
   `owner-effects.ts` (and, for `sessions.register`, outside `registerThread` in `brain-bridge.ts`).
   It costs ten lines and turns "a reviewer found another path" into a red test.
3. **A persistence round-trip test**: every stored artifact in the table of 3.1 written with a
   guest origin, reloaded, yields a guest origin; written without one yields a guest origin.

### 3.4 One registration point

Ground truth for "this thread is the owner's main conversation" is the bridge's own state:
`codex-thread.json` and `controls.recent`. Every path that makes a thread main already ends in
`CodexSession.saveThread` or starts from the saved id [V]: constructor restore → `openThread`,
`resume`, `getThread`, `fork`, `openArchive`, `recentTurns`, `previousTurnIdle`. So registration
moves from "an intercepted RPC that happens to run in an owner execution" to the session itself.

`plugin/src/codex/session.ts`:

```ts
type Settings = { …
  /** Called for the thread the session adopts as its main conversation; idempotent; may throw. */
  onMain?: (threadId: string) => Promise<void>
  /** Wraps the thread/start, thread/resume or thread/fork that opens the main conversation. */
  aroundMainOpen?: <T>(open: () => Promise<T>) => Promise<T>
}
private mainRegistered: string | null = null

private async registerMain(id: string): Promise<void>   // calls onMain, sets mainRegistered; on throw: onWarning, stays unset
private async getThread(): Promise<string> {
  if (this.threadId && !this.needsResume) {
    if (this.mainRegistered !== this.threadId) await this.registerMain(this.threadId)   // retry after an earlier failure
    return this.threadId
  }
  return this.openThread(this.threadId)
}
```

- `openThread(expected)`: `registerMain(expected)` **before** `thread/resume` (a `resume_reemit`
  SessionStart hook resolves the registry during the RPC), the RPC inside `aroundMainOpen`, then
  `saveThread(id)` and `registerMain(id)`.
- `fork()`: the `thread/fork` inside `aroundMainOpen`, then `saveThread(id)` and `registerMain(id)`.
- Nothing else calls `onMain`. `resumeSide` (3.5) and `openSideThread` never do.

`plugin/src/codex/brain-bridge.ts`:

```ts
/** The single writer of session roles. */
async function registerThread(sessionId: string, role: SessionRole): Promise<'registered' | 'kept' | 'refused'>
// absent → write; same scope and role → kept; another role or scope → refused (warn, nothing written)

registerOwnerMain(threadId: string): Promise<void>      // registerThread(threadId, 'owner'); 'refused' throws
mainOpen<T>(open: () => Promise<T>): Promise<T>          // AsyncLocalStorage<true> around a main open
```

- `request('thread/resume')` registers nothing (the block at `:531-541` goes away).
- `request('thread/start' | 'thread/fork')`: the role is `owner` only inside `mainOpen`; otherwise
  it is the execution role with `owner` lowered to `guest`. An owner execution can therefore no
  longer make an arbitrary thread an owner session; only the session's main-open path can. The
  intent / claim check at `:546-569` is kept as is.
- `sessionStarted` stops being called from outside `registerThread`.
- A `guest` or `side` entry is never upgraded. A refused main thread leaves `isOwner` false, the
  turn degrades as today and the owner sees `BRAIN_UNAVAILABLE`; the warning names the thread.

`server.ts` wires `onMain: id => brain.registerOwnerMain(id)` and
`aroundMainOpen: open => brain.mainOpen(open)` in the `CodexSession` settings (`:676`).

Effect on the open findings: startup goal restore, `/cc resume` and inbox recovery all pass through
`openThread` → `registerMain`; a path that set `needsResume = false` without registering is retried
by `getThread` on the next turn (A1). A forked goal thread and an archive thread are registered
`owner` inside `mainOpen` (N2).

### 3.5 Side-thread recovery

`plugin/src/codex/session.ts`:

```ts
/** Loads a side thread on this connection for reading. The main thread, model, usage and state file are untouched. */
async resumeSide(threadId: string): Promise<void>
// guard threadId !== this.threadId; thread/resume { cwd, ...permissions(), model?, threadId, excludeTurns: true }
// (the key set the relay admits, codex-root-relay.py:110); sideThreads.set(threadId, undefined); no saveThread, no onMain
```

The relay adds a resumed thread to `opened` whatever its role (`codex-root-relay.py:611-615`) [V], so
`sideTurns` and `threadIsIdle` work afterwards. Brain registers nothing for it (3.4); its stored
`guest` entry stays, and the SessionStart hook gives a non-personal role nothing (`brain.ts:81`) [V].

`plugin/src/codex/inbox.ts`:

```ts
export type RecoveredTurn =
  | { kind: 'found'; turn: Record<string, unknown> }
  | { kind: 'missing' }                    // history was read, the turn is not in it (or no turn id was saved)
  | { kind: 'unreadable' }                 // the thread could not be resumed or listed
export async function recoveredTurn(turnId, thread, history): Promise<RecoveredTurn>
```

`history.side(thread)` becomes `resumeSide` then `sideTurns`; its rejection maps to `unreadable`,
never to an empty list.

`resumeRecoveredInbox` (`server.ts:2826-2866`):

| result | action |
|---|---|
| `found`, side thread not idle | keep the record, retry on the timer (a side turn can outlive the bridge behind the relay) |
| `found`, completed with an answer | deliver through the normal path with `inbox.activeOrigin` (a guest origin: no owner work, no files) |
| `found`, not completed; or `missing` | today's notice, Brain exchange marked `failed`, `inbox.finish` |
| `unreadable` | **keep the record**; one owner notice per bridge start («Не удалось прочитать результат изолированной задачи, пробую ещё раз»); retry on the timer up to 5 times; then write a dead letter (`type: 'isolated-turn-lost'`, thread, turn id, message id, no text), send the final notice, mark the Brain exchange `failed`, `inbox.finish` |

The active slot blocks `inbox.take()` (`inbox.ts:194`), so an unreadable side thread must not hold
the queue forever: bounded retries, then a durable dead letter instead of a silent clear.
`runAgentTurn` passes `saveSideTurn` to `runSide` so an agent turn is recoverable the same way.

---

## 4. Minimal change set

No rewrite of M5: the journal, facts, permits, snapshot, summarizer, hooks and the contract stay.

| file | change | approx. size |
|---|---|---|
| `plugin/src/codex/turn-origin.ts` (new) | types, `classifyTurn`, `ownerOrigin`, schema, parse | 110 lines |
| `plugin/src/codex/owner-effects.ts` (new) | five typed wrappers | 60 |
| `plugin/src/codex/brain-origin.ts` | unchanged; `classifyTurn` calls it per message | 0 |
| `plugin/src/codex/provenance.ts` | `turnIntent(origin, …)` | 5 |
| `plugin/src/codex/inbox.ts` | `Active.origin`, `SideJob.origin`, `activeOrigin`, legacy rule, `withoutOwnerMetadata` condition; `RecoveredTurn` | 50 |
| `plugin/src/safety/outbox.ts` | `OutboxItem.origin`, `enqueue` options, load validation | 20 |
| `plugin/src/codex/questions.ts`, `plugin/src/state/open-question-store.ts` | origin type is `StoredTurnOrigin` | 10 |
| `plugin/src/codex/session.ts` | `onMain`, `aroundMainOpen`, `registerMain`, `resumeSide` | 45 |
| `plugin/src/codex/brain-bridge.ts` | `registerThread`, `registerOwnerMain`, `mainOpen`, role source for start/fork, drop the resume upgrade, media cue, delta stash | 70 |
| `plugin/src/codex/server.ts` | call sites listed in 3.2, 3.4, 3.5 | 120 changed lines, no new control flow except the recovery table |

---

## 5. Slice plan

Both slices: failing test first, red and green runs in the report; gate is
`cd plugin && bun test --cwd .` and `bun x tsc --noEmit -p .`; no new dependencies.

### Slice O1: origin carrier and registration point

Closes **A1, N2, A3, A4, N1, A5 album, A5 media cue, A5 delta**. Files: everything in section 4
except `resumeSide`, `RecoveredTurn` and the recovery table.

Acceptance tests (new unless noted):

| # | test | file |
|---|---|---|
| O1-1 | A pre-M5 thread in the state file, bridge starts with a saved goal: `codex.goal()` runs outside any execution; the next owner-direct turn gets a permit and first-turn HOT. | `tests/codex/brain-bridge.test.ts` |
| O1-2 | Same for `/cc resume <id>` of an unregistered thread, and for `previousTurnIdle()` during inbox recovery. | same |
| O1-3 | `onMain` throws once: the turn runs degraded, the following owner turn registers and gets a permit (`getThread` retry). | `tests/codex/side-session.test.ts` or a new `main-registration.test.ts` |
| O1-4 | `codex.fork()` and `openArchive()` outside an execution register the new main thread as `owner`. | `brain-bridge.test.ts` |
| O1-5 | An owner execution that opens a side thread registers it `guest`; `registerOwnerMain` on a `guest` or `side` entry is refused and writes nothing. Replaces the existing test at `brain-bridge.test.ts:252`. | same |
| O1-6 | Isolated turn whose final reply is «Жду твоего ответа», reminders on: the reminder record carries a guest origin; `leases.recordQuestion` is not called; `brain.openQuestions` receives no snippet. | new `tests/codex/origin-carrier.test.ts` |
| O1-7 | Same reply sent through the outbox after a 429: the persisted item carries the origin; after a reload and `flushDue` the result equals O1-6. | same + `tests/codex/outbox-legacy.test.ts` (item without origin) |
| O1-8 | Isolated turn, live path: reply contains a blocker phrase, an attachment marker and a restart marker; no pending owner task, no file sent, no restart requested, no continuation. | `origin-carrier.test.ts` |
| O1-9 | Same turn recovered after a restart from a `running` and from a `ready` inbox record: same result as O1-8; `active.work` is stripped at load. | `tests/codex/inbox-actions.test.ts` |
| O1-10 | Persistence round trip of 3.3 item 3 for inbox active, side job, outbox item, question card, reminder record; a record without origin loads as guest; the pre-M5 inbox exception loads as owner. | `origin-carrier.test.ts` |
| O1-11 | Album: first item plain caption, second item with a block quote → `owner-forward`, isolated, no permit. Album of plain captions → `owner-direct`, journal input is the joined captions. | `origin-carrier.test.ts` |
| O1-12 | Owner photo with caption without a cue: no permit; with «запомни»: permit. | `brain-bridge.test.ts` |
| O1-13 | Degraded mode: `turn/start` rejected once, accepted on retry: the delta line is in the accepted turn's text. | `brain-bridge.test.ts` |
| O1-14 | Sink census (3.3 item 2). | new `tests/codex/owner-sinks.test.ts` |
| O1-15 | Regression: Brain off, owner forward runs on the main thread with full owner behaviour (role `owner`, attachments, blocker). | `origin-carrier.test.ts` |

### Slice O2: side-thread recovery

Closes **A2**. Depends on O1 (`inbox.activeOrigin`). Files: `session.ts` (`resumeSide`),
`inbox.ts` (`RecoveredTurn`), `server.ts` (recovery table), `runAgentTurn` turn-id save.

| # | test | file |
|---|---|---|
| O2-1 | Fake app server that rejects `thread/turns/list` for a thread not resumed on this connection: restart after an isolated turn completed → the bridge sends `thread/resume` for the side thread, the main thread id, model and state file are unchanged, the answer is delivered once, with no files and no owner work. | `tests/codex/side-recovery.test.ts` |
| O2-2 | `thread/resume` of the side thread is refused: the record is still in `codex-inbox.json`, exactly one notice is sent; after the fifth failure a dead letter exists, the final notice is sent, the Brain exchange is `failed`, the queue moves on. | same |
| O2-3 | Side thread still running after the restart: no notice, record kept, delivered on a later tick. | same |
| O2-4 | Turn id missing from a readable history: today's notice, record finished, Brain exchange `failed`. | same |
| O2-5 | `resumeSide` never calls `onMain`; the side thread's registry role stays `guest`. | `brain-bridge.test.ts` |
| O2-6 | Relay admission: `thread/resume` then `thread/turns/list` for a second thread is accepted with the exact parameter set `resumeSide` sends. | `tests/codex/root-relay.test.ts` |

---

## 6. What may be cut to ship sooner

**Recommendation: ship O1 in this release; O2 may follow.** O1 is the release blocker: A1, A3, A4,
N1 and N2 are all "foreign text gains owner standing or the owner loses his own", which is what M5
promises not to do. O2 is a reliability gap, not a provenance one.

If O2 is cut, change two lines so the behaviour is honest and not half-built: on a recovered
`running` record with `outcome.thread` set, skip the lookup, send a notice that names an isolated
task («Результат задачи по пересланному сообщению потерян при перезапуске. Перешли его ещё раз»),
mark the Brain exchange `failed`, finish the record.

Risk left by cutting O2 [I]: a forward or an agent message whose turn finished inside a restart
window loses its answer. The owner is told. The turn ran in workspace-write, so whatever it changed
in the workspace stays, and sending the message again may repeat it. It happens only when the bridge
restarts between `turn/start` of an isolated turn and delivery of its reply. No owner memory is
affected either way.

Other candidates, in order of how little they cost to cut:

| candidate | cut? | why |
|---|---|---|
| reuse of a side thread by an isolated or `/btw` turn (`isSafeSide`, `server.ts:2040`) | may cut | every isolated turn then starts a fresh thread; removes one registry lookup path from review. Costs prompt-cache reuse on follow-ups. |
| `resume_reemit` | may cut (default is already off) | removes the need to register before `thread/resume`. |
| voice confirmation card (`server.ts:2575-2588`) | keep | it is the only thing that makes a voice turn `owner-direct`; cutting it means voice never writes memory. |
| degraded delta injection (`brain-bridge.ts:606-609`) | keep, with the O1 stash | cutting it hides `/memory` edits from the model until the next boundary in degraded installs. |

---

## 7. Verified and inferred

Verified by reading code at `e647569`: every row of section 2; that all main-thread adoption ends in
`saveThread` or `openThread`; that the relay admits `thread/resume` for any thread id of the
workspace and then `thread/turns/list` / `thread/read` for it; that the SessionStart hook returns
nothing for a non-personal role and for `resume` without `resume_reemit`.

Inferred, not run: that a direct (non-relay) app server needs or tolerates `thread/resume` before
`thread/turns/list` on a thread started by an earlier connection; that `thread/resume` of a side
thread with the configured `approvalPolicy` / `sandbox` has no effect until a turn starts there
(no turn is started in recovery); the line counts of section 4. No test was run and no fake app
server was exercised for this note.

---

## 8. Deviations made while implementing O1

Each one is a small change from sections 3.1–3.4; the reason is given next to it.

- **`goalOrigin` is `mainOrigin(thread)`.** The same owner origin of the main thread serves the goal result
  and the export of the owner's open questions (`syncBrainQuestions`, cards asked with no turn), so one
  name covers both. Also added: `storedOrigin` (plain persisted copy), `legacyOwnerOrigin` (the pre-M5
  inbox rule of 3.1) and `ownerWords` (the journal text of an owner-direct turn).
- **Album rule.** A media item without a caption carries no text, so it does not lower an album whose
  other items carry the owner's own words. Otherwise an ordinary album with one caption (Telegram puts it
  on the first item only) would become `owner-forward` and lose the owner rights it has today.
- **`onMain` resolves `boolean`.** `false` means nothing was registered (Brain is off). The session then
  tries again on the next turn, so turning Brain on later still registers the main thread.
- **`brain.execution(role, input)` keeps its signature.** server.ts passes `origin.role`, so the three
  role expressions are gone without rewriting every bridge test. The role is still derived only in
  `classifyTurn`.
- **owner-effects API.** No `work(by, active)`: `turnIntent(origin, …)` already removes continuation,
  restart, lease and task text from a foreign turn. Added `settlePendingTask(by, thread)`, and
  `withdrawPendingTask(thread)` for owner commands (/stop, /goal pause): it only clears owner state, so it
  needs no turn. Added helpers that take a `TurnOrigin` and narrow inside (`questionSeen`,
  `replyAttachments`, `exportOpenQuestions`), so tests can check the foreign behaviour. The census allows
  `extractAttachments` in `conversation-export.ts`: it only renders history and sends nothing.
- **`sendFinalText(text, origin, …)`.** The origin is a required second positional parameter, not an
  options object. That is a smaller diff with the same compile-time guarantee.
- **Old question records read as guest.** A reminder record or card with the old `{thread, role}`
  shape, or with no origin, reads as a guest's, which fails closed. Cards asked without a turn origin
  are also no longer the owner's autonomy questions: the voice-transcript confirmation and the
  external-service `ask`.
- **Media without a cue gets no permit key in its text either.** A key without a permit would only
  produce refused writes.
