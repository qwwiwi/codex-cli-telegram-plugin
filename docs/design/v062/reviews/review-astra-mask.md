## Summary

Verdict: BLOCK  
Risky areas reviewed were privacy redaction on disk, concurrent queue updates, and Telegram sends and retries. An in-flight rescrub can drop unsent text, and a 429 retry can expose a listed word across two messages.

## Findings / Changes

### Delivered

- **(a) Partly met, open.** Registration triggers `rescrub()`, flush scrubs before its first send, and every save rechecks snippets. Two failures remain in queue processing. `plugin/src/codex/server.ts:266`, `plugin/src/safety/outbox.ts:375`, `plugin/src/safety/outbox.ts:710`.
- **(b) Partly met, open.** The separator works for words registered before the next piece is prepared. Registration during 429 backoff bypasses that check. `plugin/src/channel/tools.ts:368`.
- **(c) Met, closed.** Each upload attempt rereads and masks `reply.txt`. A failed read rejects before `bot.api.sendDocument` receives a file. `plugin/src/channel/tools.ts:680`, `plugin/src/channel/tools.ts:784`, `plugin/src/safety/rate-limited-telegram-api.ts:929`.
- **(d) Met, closed.** Both text deferral paths carry the plan and sent count. `plugin/src/codex/server.ts:1430`, `plugin/src/codex/server.ts:1464`.

### Design

The queue saves synchronously and filters the live item array by identity. The race concerns **which cut the acknowledgement advances**. During the await, rescrub can replace the plan beneath the outstanding piece. `plugin/src/safety/outbox.ts:411`, `plugin/src/safety/outbox.ts:692`.

### Code

1. **High — unsent text lost.** Queue `abcdefghijklmnop` + `"x ".repeat(1992)` + `ABCDEFtail`. Hold acknowledgement of piece one, register `abcdefghijklmnop`, call `rescrub()`, then acknowledge. Executing the production plan functions gave original cuts `[4000,4010]`, revised cuts `[4000,4004]`, and remaining text `tail`. `ABCDEF` never reaches the chat. Preserve the outstanding cut through rescrub and commit its mapped boundary on success. On 429, leave it unacknowledged.
2. **High — listed word exposed on retry.** Send a first piece ending in `MASKME`. Return 429 for the next piece `] tail`, then register `MASKME]` and `MASKME[` during backoff. Executing the production retry mask produced `[REDACTED] tail`. The two delivered pieces now spell `MASKME[`. Apply the separator check after the final mask on every tool-message attempt, using the actual delivered prefix.
3. **High — one unmaskable item prevents queue cleanup.** Queue `[REDACTED]`, then register that literal. The production mask throws `MaskFixedPointError`. `rescrub()` exits before persistence, leaving the listed literal on disk. Subsequent flushes hit the same exception before sending even unrelated chats. Handle this per item, replacing the offending payload with a safe, non-deliverable record and persisting the remaining scrubbed items. `plugin/src/safety/outbox.ts:667`.

The UTF-16 check passed. Prefixing a 4000-unit piece produced 4001 units and shifted a two-unit emoji entity from offset 1 to 2 with its length intact. No gate-results artifact was present.

### Blocking

- `plugin/src/safety/outbox.ts:692` — preserve the in-flight piece boundary to prevent loss of unsent text.
- `plugin/src/channel/tools.ts:368` — recheck the actual seam after retry-time masking.
- `plugin/src/safety/outbox.ts:667` — isolate masking failures so listed text leaves disk and other chats continue.

### Non-blocking

none

## Evidence

- `git rev-parse HEAD` returned `c3c6d1375e734e382a89a5e32df3530ee15f85bf`. Reviewed all ten changed plugin files against `49ee963`. `git diff --check` passed.
- Read-only `bun --no-install -e` checks exercised `resumePlan`, `planPieces`, `separateSeam`, `maskPiece`, and `maskString`. Queue persistence and retry ordering were verified by tracing their callers.

## Not done / uncertain

The brief reports a clean typecheck and 1886 passing tests. No gate artifact independently ties that run to HEAD. The read-only, socket-disabled job did not rerun the full suite, disk-backed queue tests, or Telegram integration tests.

## Forks

none

## Progress

- 13:38 UTC Reviewed the diff, registration hook, queue persistence, and transport retry paths.
- 13:39 UTC Reproduced the boundary loss, retry disclosure, and masking exception with production functions. Checked UTF-16 offsets and message length.
