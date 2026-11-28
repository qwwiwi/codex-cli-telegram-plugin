## Summary
Verdict: SHIP

This was a control review of the delta `b7e67bc..919f34b` in `plugin/`. I checked the three conditions from the brief: N1 / Astra #1, N2 / Astra #2 and Astra #3. I wrote my own repro scripts and ran them against a copy of the code at the reviewed HEAD. All three conditions are **closed**: my earlier 16-character-loss and 6-character-duplication repros no longer fail, the seam is rechecked on every send attempt, and an item that cannot be masked is withheld without stopping the queue. I found nothing blocking. There are two small non-blocking notes.

## Findings / Changes

**Risky areas:** concurrency (a rescrub running while a send is in flight), external sends (Telegram text and the 429 retry path), and data on disk (masked text in `outbox.json`). I reviewed these first. The diff touches no auth, money or migrations.

### 1. Delivered
- **(1) N1 / Astra #1 – closed.** During a send, `outbox.ts:428-433` sets `inFlight`. A rescrub during that window then counts the piece on the wire as sent: `remasked` (`outbox.ts:352`) passes `done = sent + 1`, so `resumePlan` maps that piece's end through the edits instead of cutting it again. The `finally` clears `inFlight` before `item.sent += 1`, with no await between them. Removal now compares with `item.plan.cuts.length` (`outbox.ts:442`), not the stale piece count. Verified by repro:
  - My original 16-character-loss case (`луна-река-звезда-ветер-лес`) now passes, and so does the 6-character-duplication case (`Kot7`).
  - Also passing: a 3-piece reply, a 429 on the piece in flight, and a plain error on the piece in flight.
  - Astra's case `[4000,4010]→[4000,4004]` is covered by `mask-fix3.test.ts`.
- **(2) N2 / Astra #2 – closed.** The wire guard is now `separateSeam(before, maskPiece(...))` (`telegram-stack.ts:33-34`), so the seam check runs after the final mask. It runs on every attempt: `createTelegramApi.sendMessage` calls `guardText` with `opts.sentBefore` (`tools.ts:695`), and the rate limiter re-invokes `raw.sendMessage` through its thunk on retry (`rate-limited-telegram-api.ts:845`). `sendTextReply` now passes `sentBefore: sentShown` instead of the plan's own text (`tools.ts:371`). Verified by repro of Astra's case (`MASKME` + `] tail`, with `MASKME]` and `MASKME[` registered during the backoff):
  - Old guard: produces `[REDACTED] tail`, and the two delivered messages spell `MASKME[`.
  - New guard: produces `…[REDACTED] tail`, and no listed word reads whole across the two messages.
  - When every separator is itself blocked, the guard throws `MaskFixedPointError`, so nothing is sent.
- **(3) Astra #3 – closed.**
  - `scrubItems` catches `MaskFixedPointError` per item and calls `withhold` (`outbox.ts:703-716`).
  - `flushDue` does the same before each piece; it saves at once and moves on to the chat's next item (`outbox.ts:395-406`).
  - `persist` covers the snippet path (`outbox.ts:766-773`).
  - `withhold` empties the plan, the question and `sentBefore`, and logs only the chat id and item id (`outbox.ts:739-752`).
  
  Verified by repro. A queue held three items: an unmaskable one in chat 1, a normal one in chat 1, and one in chat 2.
  - After `rescrub`, `outbox.json` no longer contains the literal.
  - `flushDue` then sent `1:same chat next` and `2:other chat` and the queue emptied.
  - Registering the literal in the middle of a flush gives the same result: the first and third items of chat 1 and chat 2 all go out, and nothing is left on disk.
  - The log never contains the text.

### 2. Design
The fix follows the minimal fixes proposed in both reviews: the in-flight cut is kept and committed only when the send succeeds; after a 429 the piece stays unacknowledged and is cut again; the seam is rechecked after the final mask; a mask failure is handled per item. Nothing beyond the brief's scope was added.

### 3. Code
The code is sound for the three conditions. Two new notes, both non-blocking. Neither lets a listed word reach Telegram, and neither loses a reply that could have been sent:
- `outbox.ts:446-449`: suppose a rescrub withholds the item while one of its pieces is on the wire. When that send succeeds, `total` is 0, so `view` keeps `brainKey`, and `onDelivered` records the Brain exchange as complete even though the tail was withheld. Checked by reading the code only, no repro. Possible fix: mark withheld items and skip completing the exchange for them.
- `tools.ts:375`: `sentShown += piece.text` stores the text from before the guard, not what the guard actually delivered (masked, possibly with a separator in front). So the seam context for the next piece can differ from the real wire text where a value was masked on retry. That only matters for a listed value built from a marker tail plus the next piece. Checked by reading the code only; it is a contrived case.

### Blocking
none

### Non-blocking
- `plugin/src/safety/outbox.ts:446`: a piece in flight whose item gets withheld still completes the Brain exchange (`brainKey` is kept when `total === 0`). Fix: skip completing it for withheld items.
- `plugin/src/channel/tools.ts:375`: `sentShown` keeps the text from before the guard, not the delivered (masked) text. Fix: let `sendMessage` return or record the shown text, or mask `sentShown` again before the next seam check.

## Evidence
- `git rev-parse HEAD` → `919f34b5a4773e57ced527482b052b64f4b9ce14`, which is the reviewed commit. `git diff --stat b7e67bc 919f34b`: 4 files changed (`tools.ts`, `telegram-stack.ts`, `outbox.ts`, `tests/codex/mask-fix3.test.ts`).
- I copied `plugin/` and `codex-brain/src` into the job's `tmp/rv` and ran `bun install --frozen-lockfile` there (lockfile dependencies only; the worktree is untouched).
- `bun tmp/rv/plugin/zz/repro.ts` (real Outbox, fake `sendFn`):
  - `control lens [4000, 3226] restContinuous true`
  - `N1 shorter (16-char loss) lens [4000, 3226] restContinuous true leakAfter false left 0`
  - `N1 longer (6-char dup) lens [4000, 3204] restContinuous true leakAfter false left 0`
  - `429 in-flight lens [4000, 4000, 3210] restContinuous true` (the piece is sent again masked and the rest follows once)
  - `err in-flight` (same as the 429 case)
  - `3p … tailOk true`
  - Word cut inside the piece in flight: piece 0 ends `ZXCVBNMAS`, piece 1 starts `[REDACTED] a0000`. The cut moves to the start of the marker; the partial word in piece 0 was already on the wire before the word was registered.
  - `#3 rescrub disk has literal false size 3`
  - `#3 flush wire ["1:same chat next","2:other chat"] disk literal false size 0`
  - `#3b flush wire ["1:first","1:third","2:other chat"] disk literal false size 0`
  - `log has literal false`, 2 `withheld` warnings
- `bun tmp/rv/plugin/zz/seam.ts`:
  - `old "[REDACTED] tail" spells ["MASKME["]`
  - `new "…[REDACTED] tail" spells []`
  - `allblocked threw MaskFixedPointError`
- `tsc --noEmit` on the copy: the changed files have no errors. The only errors come from `codex-hooks/`, which I did not copy into `tmp/`.
- Files read: the full diff, `outbox.ts:340-500` and `:686-790`, `reply-plan.ts:65-125`, `visible.ts:424-465`, `tools.ts:340-395` and `:640-700`, `rate-limited-telegram-api.ts:836-845`, and both earlier review reports.

## Not done / uncertain
- **The test suite was not run.** The job guard refuses `bun test` ("bun running … a shell indirectly"), so neither `mask-fix3.test.ts` nor the full suite ran here. I covered the same scenarios with standalone `bun` scripts that call the production `Outbox`, `maskPiece` and `separateSeam`.
- **No gate artifact.** There was no `sources/` directory and no `<job id>-gate-results.json`, so no green `scripts/check.sh` result is tied to this HEAD. The orchestrator should run `scripts/check.sh` on `919f34b` before merging.
- **N2 was checked at the guard level, not end to end.** I did not run the fake Bot API end to end through `createTelegramStack`. Instead I read the code to confirm that the retry goes back through `createTelegramApi.sendMessage` and the guard (`rate-limited-telegram-api.ts:845`).
- **Copy blocked.** The guard refused copying the whole `codex-brain/` directory, so I copied only `codex-brain/src`.
- **No subagents were used.**

## Forks
- Repro scripts in a tmp copy, run with `bun <file>` / `bun test`, which the job guard refused / the scripts exercise the same production functions and stay inside the job dir.
- Conditions closed on repro alone / reading the code only / the brief asks to rerun the original repros.

## Progress
- 14:00 UTC read the delta diff and both earlier review reports
- --:-- read the flushDue/remasked/scrubItems/withhold/persist code, resumePlan, separateSeam/maskPiece, and the guard wiring and retry path
- --:-- copied plugin and codex-brain/src into tmp/rv and installed deps; `bun test` refused by the guard
- --:-- wrote and ran repro.ts (N1 loss/duplication, 429, error, 3 pieces, Astra #3 in rescrub and flush): all closed
- --:-- wrote and ran seam.ts (Astra #2, old vs new guard): closed; ran tsc on the copy
- 14:04 UTC wrote PROGRESS.md and this report
