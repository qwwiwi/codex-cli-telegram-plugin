## Summary
Verdict: BLOCK  
Risky areas reviewed first: Telegram sends and edits, live redaction during retries, and inbox migration and persistence.  
The original review scenarios are closed in `c94241c..c491485`. Three additional cases expose a registered value or drop a reply.

## Findings / Changes

### Delivered

| Item | Status | Original closure |
|---|---|---|
| S1 | Closed | Tool masks before cutting. `tools.ts:338` |
| S2, N2 | Closed | Server and tool replan per piece. The wire guard checks the retry seam. `server.ts:1381,1455`, `tools.ts:340,640` |
| S3 | Closed | The literal placeholder fails closed. `visible.ts:393` |
| S4, B1, N1 | Closed | The wire guard checks buttons and effective upload names. `tools.ts:642,702,731,751` |
| S5 | Closed | The original legacy and v3 fixtures are masked before save. `inbox.ts:79,96` |
| S6, N6 | Closed | Zero and repeated cuts preserve receipts. `reply-plan.ts:53` |
| S7 | Closed | Guest sizing precedes staging. Guest answers and rich edits retry the same text. `tools.ts:1109`, `safe-telegram-api.ts:300,378` |
| N4 | Closed | Incomplete plain fallback produces a notice. Complete fallback upgrades silently. `inbox.ts:417` |
| N5 | Closed | Explicit entity-error codes trigger plain retry in the stub. `safe-telegram-api.ts:149,164` |
| N3 | Accepted | Existing tests import both helpers. `html-chunk.test.ts:9`, `server-reply.test.ts:32` |

### Design

G1 requires checking the displayed continuation. G3 requires masking before persistence. The seam-mapping and migration failure paths below violate those guarantees.

### Code

All three blockers were reproduced with the production helpers in memory. The original brief covered seam retries and migration persistence. **Brief gap for reply loss:** require the reply tool to preserve delivery when the new cutter cannot partition valid plain text.

### Blocking

- `plugin/src/safety/redact.ts:307` — Send `'x '.repeat(1997) + 'MASKME] tail'` and register `MASKME]` after piece 0. Both replanning and retry emit `] tail`, completing the registered value. Map seams using the full match span, including the unchanged suffix.
- `plugin/src/codex/inbox.ts:486` — Migrate legacy parts `['Hello\n\n', 'MASKME' + ' '.repeat(3994)]` with `text:0=sent` and `MASKME` registered. Masking expands the pending part, cutting throws, and the constructor saves the unmasked v3 plan. Persist masked text before handling the cutting failure.
- `plugin/src/channel/tools.ts:338` — Plain reply `'A\n\n' + ' '.repeat(8000) + 'B'` throws before the first send. The previous splitter delivered both letters. Use a masked document fallback when packing fails.

### Non-blocking

- `plugin/package.json:11` — No daemon gate-results artifact was supplied for the reviewed HEAD.

## Evidence

HEAD `c491485b13bc3f42702dc37c96735d03c17ee7ef`. `git diff --check` passed. `visible-text` and `html-chunk` passed 22 tests. In-memory Bun probes reproduced all blockers and checked the original seam, migration, receipt, and entity-retry cases. Buttons and filenames were verified by code inspection. Both prior reviews were read as evidence.

## Not done / uncertain

Full suite, typecheck, disk-backed migration, and Telegram transport checks were unrun. Test discovery for the transport suites reported missing `grammy`. The job disallows writes and sockets. Live entity-error wording remains unverified. Capture two consecutive Telegram messages showing the first piece ending in `MA` and the second starting with `[REDACTED]` followed by the intact tail.

## Forks

none

## Progress

- 09:33 UTC Verified HEAD and opened both prior reviews.
- 09:35 UTC Reproduced the seam leak, unmasked migration, and reply loss.
- 09:36 UTC Finished offline checks and checked for gate evidence.
