## Summary
Verdict: SHIP WITH FIXES

I reviewed `git diff 49ee963 c3c6d13` in plugin/: outbox rescrub, scrub before the first send, separateSeam, maskText and the enqueueReply removal. All four items do what the brief asks. I ran a unit-level repro that confirms a defect: if `Outbox.rescrub()` runs while an outbox piece is being sent and it changes that item's plan, it re-cuts the piece already on the wire. That loses or duplicates text. Today's only caller (onIssued, which fires on a freshly minted random key) can't trigger it, so it is Non-blocking but latent. Nothing has a reproducible production failure, so Blocking is empty.

## Findings / Changes

**Risky areas touched:** secrets and redaction, external sends to Telegram, and concurrency (rescrub runs while flushDue is awaiting a send). Data at rest: outbox.json. I reviewed these first.

### 1. Delivered
- (a) Rescrub on registration, scrub before the first awaited send, snippets re-masked on every save: **met**. See `plugin/src/safety/outbox.ts:665-707`, `:374-376`, `:394-395`, `:705-706`; `brain-bridge.ts:97`; `server.ts:267`.
- (b) separateSeam in sendTextReply: **met**. See `plugin/src/format/visible.ts:456-465`, `plugin/src/channel/tools.ts:368-375`.
- (c) reply.txt masked inside each upload attempt: **met**. See `tools.ts:389`, `:679-682`, `:784-785`. If the file read fails, readFile rejects, so nothing is uploaded and nothing unmasked goes out.
- (d) Unreachable enqueueReply fallback removed: **met**. See `server.ts:1424-1430`. `enqueueReply` is now private (`outbox.ts:272`) and nothing outside outbox.ts calls it (checked with grep).

### 2. Design
The change follows G3 in `docs/design/v061/masking-entities-final.md` §3: plans and outbox items are re-masked and saved before the send is awaited. The design's Outbox section says flushDue runs the resume steps "before each send". rescrub adds a second re-cut point that can run in the middle of a send, and the design does not cover that (finding N1).

### 3. Code
**N1 (verified by repro, latent): rescrub re-cuts the in-flight piece.**
- Where: `plugin/src/safety/outbox.ts:666` → `scrubItems` → `remasked(item)` at `outbox.ts:690`.
- Mechanism: while `flushDue` awaits `send(...)` at `outbox.ts:410`, `item.sent` still points at the piece in flight. So `resumePlan(plan, sent, …)` treats that piece as pending and cuts it again. After the send, `item.sent += 1` and the next piece starts at the new cut, not where the sent piece actually ended.
- Repro: `tests/zz-dbg.test.ts`. The text is 7.2k characters in two pieces. While piece 0 is in flight, the test adds a word that appears in piece 0 and calls `rescrub()`.
  - With the word `луна-река-звезда-ветер-лес`, the masked text gets shorter, so the cut moves later: 16 characters (`" a0662 a0663 a06"`) never go out.
  - With `Kot7`, `[REDACTED]` is longer than the word, so the cut moves earlier: 6 characters are sent twice.
  - The same runs without registration pass.
- Knock-on effect: `item.sent >= pieces.length` at `outbox.ts:417` compares against the old piece count. If the re-cut adds a piece, the item can leave the queue with its tail unsent. The re-cut can also flip `item.document` while the piece is out.
- Production reachability: not reachable today. The only runtime registration is `mintPermitKey` (`brain-bridge.ts:88-98`), which adds a fresh 18-byte random hex key and then fires onIssued. No queued text can contain that key, so `scrubItems` changes nothing. Any future path that adds a list word at runtime and calls `rescrub()` (which is what its doc comment invites) would make this live.
- Minimal fix: have flushDue mark the item it is sending (e.g. `this.inFlight = item`), and have scrubItems mask that item with `done = item.sent + 1` (or skip re-cutting it and only re-mask text and snippet). Add a test with rescrub during a pending send.

**N2 (code reading): separateSeam checks before the wait, the send happens after.** `tools.ts:368` runs separateSeam when the piece is planned, but the wire guard only masks with `sentBefore: next.before`, the plan's text, not `sentShown`. A word registered while the piece waits in the rate limiter is not seam-checked against what was really sent. The brief accepts the related "seam separator only in tools.ts", so this is a note. Fix if wanted: pass `sentShown` as the guard's seam context.

**Checked and fine:**
- Separators `…`, `·` and `|` are each one UTF-16 unit, so the `+separator.length` entity shift is right.
- Pieces are cut at MESSAGE_PREFERRED_LIMIT 4000, so +1 stays under 4096.
- A separator that would itself complete a word is skipped (`visible.ts:459-461`).
- Matching is exact and case-sensitive in both mask and spansSeam (`safety/redact.ts:357`), so they agree.
- Scrub then save has no await in between (`outbox.ts:375`, `:394-395`), so a crash cannot land between them. The save is atomic (tmp + rename).
- A failed save is still only logged (`persist` catch). That was already the case before this change.
- No test covers maskText when the file read fails. The code fails closed (nothing is uploaded).

### Blocking
none

### Non-blocking
- `plugin/src/safety/outbox.ts:666` (with `:690`, `:410-417`): rescrub during an in-flight send re-cuts the piece on the wire and loses or duplicates text (reproduced at unit level; not reachable from today's only caller). Fix: re-cut the in-flight item with `done = sent + 1`, or skip it, and add a test. Brief gap: the brief named the concurrency risk, but the executor's tests only call rescrub with no send pending (`mask-v062.test.ts:49`). The brief should have required "rescrub while a send of a multi-piece item is pending".
- `plugin/src/channel/tools.ts:369`: the wire guard's seam context is `next.before`, not `sentShown`, so a word registered after separateSeam and before the HTTP request is not seam-checked against what was really sent (accepted scope, note).

## Evidence
- `git rev-parse HEAD` → c3c6d1375e734e382a89a5e32df3530ee15f85bf (equals the reviewed commit).
- I read `outbox.ts:290-485` and `:640-720`, `reply-plan.ts:1-140`, `tools.ts:325-400` and `:675-790`, `visible.ts:395-465`, `brain-bridge.ts:75-100`, and design §3 plus its Outbox section.
- I copied plugin/ and codex-brain/src into the job's `tmp/` and ran `bun install --frozen-lockfile` there (lockfile deps only; the worktree is untouched).
- Repro `tests/zz-dbg.test.ts`:
  - Control, no registration: wire pieces `[4000, 3228]`, text continuous.
  - `луна…` registered mid-flight: cuts `[4000,7228]` → `[4000,7212]`, wire `[4000, 3212]`, piece 1 starts `"64 a0665 a"` instead of `" a0662 a06"` → **fail** (text lost).
  - `Kot7` registered mid-flight: cuts → `[4000,7212]`, piece 1 starts `"64 a0665"` while piece 0 ended `" a0664 a06"` → **fail** (text duplicated).
- `bun test mask-v062 mask-fix2` → 10 pass, 0 fail.
- `bun test brain-bridge server-reply outbox visible` → 84 pass, 1 fail, 1 error. The error is `Cannot find module '../../../plugin/src/safety/redact.js'` from my `tmp/codex-brain` copy: my directory is named `plugin-copy`, not `plugin`. It is a layout artifact of my setup, not a code failure.
- No `sources/` gate-results file exists in the job dir, and there is no `scripts/check.sh` in the repo.

## Not done / uncertain
- The full suite and `scripts/check.sh` were not run. The job guard refused `bun test` over whole directories, and the repo has no check.sh. Only filtered test files ran, and one of them could not load in my tmp layout.
- No gate-results artifact was available, so the executor's own green run is unverified.
- N2 comes from reading the code; I did not run a repro for it.
- I assumed `exactSecrets(process.env)` is fixed at startup and that minted keys are the only runtime additions. A grep for other `secrets` mutations found none.
- I did not check how `reliableTelegram`/the rate limiter retries `sendDocument`. I'm relying on the comment that each attempt goes through `createTelegramApi.sendDocument` again.

## Forks
- Non-blocking for N1 / BLOCK / it fails at API level but is not reachable from the only production caller (random fresh key), and the brief's BLOCK bar is a reproducible failure on the shipped path.
- Repro in a tmp copy with installed deps / reasoning from code only / the brief asks for a reproducible failure; the worktree stayed read-only.

## Progress
- 13:34 UTC read the diff stats and the source diff
- --:-- read outbox flushDue/add/persist, reply-plan, sendTextReply, separateSeam, the maskText path
- --:-- built the tmp copy and installed deps; wrote and ran the rescrub race repro: confirmed loss and duplication, controls pass
- --:-- traced runtime secret registration: only minted keys, so the race is latent
- --:-- read design §3 and its Outbox section; ran the changed test files (10 pass; 84 pass plus 1 env error)
- 13:44 UTC wrote PROGRESS.md and this report
