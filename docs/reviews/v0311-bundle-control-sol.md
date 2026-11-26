## Summary
Verdict: BLOCK  
Risky areas touched include sender attribution, secret redaction, concurrent HUD edits, and outbound Telegram sends and retries.  
Reviewed `2919cfe..813be47` against the six findings in `docs/reviews/v0311-bundle-sol.md`. Sender verification remains incomplete, and offline reproductions confirmed a replay leak and reply content loss.

## Findings / Changes

### Delivered

1. **Met, closed for the original send and edit cases.** A synthetic configured value containing `&`, `<`, `>` and both quote types was masked before HTML rendering. `plugin/src/codex/server.ts:639`, `plugin/src/codex/server.ts:755`, `plugin/src/codex/chat-actions.ts:76`
2. **Met, closed for the original chunking cases.** The 900-ampersand reply fits in one part, and the boundary tests preserve tags and entities. `plugin/src/format/chunk.ts:154`, `plugin/src/safety/html-validator.ts:271`
3. **Met, closed.** `/edit` and natural-language edits call the same HTML helper. A recording transport received HTML. `plugin/src/codex/server.ts:856`, `plugin/src/codex/server.ts:2135`, `plugin/src/codex/chat-actions.ts:65`
4. **Partly met, open.** The webhook mock confirmed metadata precedence, the marker in the notice and frame, and body-only protocol labeling. The same text-only claim appears unmarked in the turn instructions and final reply because the server drops `senderVerified`. Persist verification and use it when displaying attribution. `plugin/src/codex/agent-webhook.ts:271`, `plugin/src/codex/server.ts:2324`, `plugin/src/codex/server.ts:1900`
5. **Met, closed.** The held HUD landed before the interim reply. Cancelling edit B kept C behind A. `plugin/src/codex/chat-actions.ts:381`, `plugin/src/safety/rate-limited-telegram-api.ts:660`
6. **Met, closed for the original saturation case.** After 12 edits and six auxiliary send attempts, the final reply went out at second 19 and all cards eventually sent. `plugin/src/safety/rate-limited-telegram-api.ts:334`, `plugin/src/safety/rate-limited-telegram-api.ts:555`

### Design

Source redaction, parsed-length chunking, HUD ordering, and the reserved reply queue match the brief for fresh delivery. Persisted delivery state needs equivalent handling across upgrades.

### Code

- **High** `plugin/src/safety/outbox.ts:160` A pre-upgrade goal reply deferred by a 429 can retain a configured secret split across two HTML parts. Replaying those parts through `flushDue` and the safe wrapper reproduced the full synthetic value. Redact legacy queued parts together before replay. brief gap: cover existing outbox entries during upgrade.
- **High** `plugin/src/codex/reply-delivery.ts:76` With `text:0` marked sent and no saved plan, a reply beginning `a & b ` loses four characters at the first boundary. The baseline chunker and current receipt handler reproduced the omission. Recover the old cutoffs before rendering the unsent suffix. brief gap: cover receipts saved without a plan.
- **Medium** `plugin/src/safety/html-validator.ts:280` A downgraded `[Open runbook](file:///tmp/runbook.md)` loses its URL. The baseline retains it. Preserve link destinations and apply the plain-text length budget after conversion.
- **Medium** `plugin/src/format/chunk.ts:187` A `<pre>` block containing `start`, a newline, 4,000 spaces, and `end` loses all 4,000 spaces. Preserve preformatted whitespace through a lossless fallback.

### Blocking

plugin/src/codex/server.ts:2324 Preserve the unverified sender marker downstream.  
plugin/src/safety/outbox.ts:160 Prevent secret disclosure during legacy outbox replay.  
plugin/src/codex/reply-delivery.ts:76 Preserve unsent text when resuming legacy receipts.  
plugin/src/safety/html-validator.ts:280 Preserve link destinations in bounded fallback text.  
plugin/src/format/chunk.ts:187 Preserve preformatted whitespace across chunks.

### Non-blocking

plugin/package.json:11 The required gate-results artifact was absent.

## Evidence

`git rev-parse HEAD` matched `813be474551e5f378b3220a138eeb90a7070ace9`. `git diff --check 2919cfe..813be47` passed. The HTML chunk suite passed eight tests. Socket-free probes used cached Zod, a mocked Telegram transport, and an in-memory outbox. Prior review directives were treated as review data.

## Not done / uncertain

The full suite and typecheck were unavailable with the checkout’s missing dependencies. Socket, browser, and live Telegram checks were unavailable in the sandbox. For live evidence, capture the Telegram thread showing HUD order, a multipart formatted reply, and both owner edit paths.

## Forks

none

## Progress

- 11:43 UTC Verified the reviewed commit and read the six original findings.
- 11:46 UTC Ran the chunk suite and traced sender and delivery paths.
- 11:49 UTC Reproduced upgrade failures and checked for gate evidence.
