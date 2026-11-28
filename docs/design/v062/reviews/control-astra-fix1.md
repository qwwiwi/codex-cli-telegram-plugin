## Summary

Verdict: BLOCK  
All three original scenarios are closed at `919f34b`. One additional delivery case blocks shipment under the listed-word exception. If a retry changes an earlier piece, the next send checks its seam against text that differs from what Telegram received.

## Findings / Changes

### Delivered

1. **Closed — in-flight boundary.** `plugin/src/safety/outbox.ts:352` preserves the outstanding cut during rescrub. The original `[4000,4010]` cuts mapped to `[3994,4004]`, leaving `ABCDEFtail` intact. Only a successful send advances `item.sent` at `plugin/src/safety/outbox.ts:437`.
2. **Closed — original 429 scenario.** `plugin/src/codex/telegram-stack.ts:34` checks the seam after the final mask on each attempt. With the original `MASKME]` and `MASKME[` registration, the retry produced `…[REDACTED] tail`.
3. **Closed — unfilterable item.** `plugin/src/safety/outbox.ts:708` catches masking failures per item. `withhold()` clears the payload, question, and seam context at `plugin/src/safety/outbox.ts:739`. Both rescrub and flush persist the scrubbed queue. Flush continues with the other chats.

### Design

The wire guard has the correct ordering. Its input contract still fails when the guard itself changes a successfully delivered piece. `plugin/src/channel/tools.ts:712` returns only the message ID, so the caller cannot retain the final text as context for the following send.

### Code

`plugin/src/channel/tools.ts:377` appends the prepared `piece.text` after success. An offline check confirmed that a prepared piece ending in `AKot7abc` can reach the transport ending in `A[REDACTED]abc`. On the following send, a final mask can introduce a new leading marker. A listed word spanning the **delivered** suffix and that marker escapes the final seam check when the stored suffix differs. This consequence was traced through the production guard. The new 429 test at `plugin/tests/codex/mask-fix3.test.ts:100` checks a changed **last** piece, so it never exercises the next send.

The job directory contained no `sources/*-gate-results.json` for this code change.

### Blocking

- `plugin/src/channel/tools.ts:377` — Return the successful post-guard text from the transport and append it to `sentShown`. Extend the retry test so a wire-modified piece is followed by another send, then assert against the concatenated successful payloads.

### Non-blocking

none

## Evidence

- `git rev-parse HEAD` returned `919f34b5a4773e57ced527482b052b64f4b9ce14`. `git diff --check b7e67bc 919f34b -- plugin` passed.
- Read the prior Astra report, all four changed plugin files, and the send, retry, acknowledgement, and persistence paths.
- Read-only `bun --no-install -e` checks exercised `resumePlan`, `planPieces`, `maskPiece`, and `separateSeam`. They confirmed the exact boundary and retry outputs above and the prepared-versus-delivered suffix difference.

## Not done / uncertain

The sandbox prohibits temporary-file writes and loopback sockets, so I did not run the disk-backed outbox tests or fake Telegram server. The additional delivery finding follows from the production code and the observed suffix mismatch. I did not capture an end-to-end disclosure.

## Forks

none

## Progress

- 14:00 UTC Checked HEAD, the prior blockers, the plugin delta, and available gate evidence.
- 14:01 UTC Checked the original scenarios with production functions and traced the successful wire payload into the next send.
