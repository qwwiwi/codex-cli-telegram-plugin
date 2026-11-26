## Summary

Verdict: BLOCK  
Risk areas: sender attribution, prompt framing, secret redaction, Telegram delivery, and HUD concurrency.  
Reviewed `26f8cb8..8c136bf`. The bundle can expose configured secrets in Telegram and drop parts of formatted replies.

## Findings / Changes

### Delivered

- **Sender and framing — closed for the supplied worker fixtures.** Precedence matches the brief, and both protocol variants receive the label. `agent-webhook.ts:109,125`
- **HTML and diagrams — partly.** Prose preserves blank lines, and a cyclic flowchart sends one numbered fallback. Owner-requested edits and long formatted replies remain open. `server.ts:653,2126`, `components.ts:179`
- **Parallel delivery — closed for the original cases.** Edits leave six slots at the default limit, a HUD move cancels waiting refreshes, and an in-flight HUD releases the send FIFO. `rate-limited-telegram-api.ts:300,548`, `context-hud.ts:470`

### Design

The queue-notice cancellation from `26f8cb8` survived the merge. In the mock, pickup suppressed notices waiting for the HUD or the send FIFO and deleted a notice that had already left. `queue-notice.ts:34,47`

### Code

- **High** `server.ts:753`, `chat-actions.ts:342` — HTML conversion precedes exact-match redaction. A recording transport recovered a synthetic configured value containing `&` from both the new prose path and the new edit path. The previous Rich send and plain edit masked it. Redact source text before rendering or splitting.
- **High** `format/chunk.ts:150`, `html-validator.ts:286` — A bold span containing 900 ampersands produced a 7,206-character plain chunk after validation downgraded it. A limit-enforcing fake rejected that part. A separate input split the opening `<b>` itself. Split on tag and entity boundaries, balance all supported tags, and bound the plain fallback.
- **Medium** `chat-actions.ts:64` — `/edit` and natural-language edits share a plain transport. A mocked edit displayed literal `**` markers. Reuse the HTML edit helper for ordinary text targets.
- **Medium** `agent-webhook.ts:94,127` — An authenticated direct caller can claim another sender in the leading line and have arbitrary text labelled as gbrain protocol. The extracted resolver and framer reproduced both. Owner provenance stays guarded. Bind authoritative attribution and protocol metadata to the authenticated worker, and mark legacy claims as unverified.
- **Medium** `server.ts:747`, `rate-limited-telegram-api.ts:625` — With a held HUD send, the mock landed an interim reply above it on HEAD. Separately, cancelling a middle HUD edit let a newer edit finish before its older predecessor. Gate interim replies on `HudAnchor` and retain the predecessor in the edit tail.
- **Medium** `rate-limited-telegram-api.ts:404` — After 12 budget uses and six auxiliary sends, the virtual-clock final reply queued at second 19 and sent at second 60. Reserve capacity specifically for replies or cap auxiliary sends separately.

### Blocking

plugin/src/codex/server.ts:753 Redact before HTML conversion on sends and edits.

plugin/src/format/chunk.ts:150 Prevent oversized fallback chunks from dropping reply content.

plugin/src/codex/chat-actions.ts:64 Apply HTML rendering to owner-requested text edits.

### Non-blocking

plugin/src/codex/agent-webhook.ts:94 Distinguish verified attribution and protocol metadata from caller claims.

plugin/src/codex/server.ts:747 Gate interim replies on the HUD.

plugin/src/safety/rate-limited-telegram-api.ts:625 Preserve edit ordering on cancellation.

plugin/src/safety/rate-limited-telegram-api.ts:404 Protect final replies from auxiliary-send saturation.

plugin/package.json:11 Gate-results artifact missing.

## Evidence

`git rev-parse HEAD` matched `8c136bf109e439b1d5246b5065fe0cd49e21a7e5`. `git diff --check` was clean. The targeted Bun edit test passed. Offline Bun probes exercised the formatter, safe wrapper, cyclic fallback, sender helpers, and mocked queues.

## Not done / uncertain

The reported 425 passes and clean `tsc` lack a gate artifact. The full suite, webhook sockets, and live Telegram were unavailable. No browser pages changed. For client evidence, capture the full Telegram thread showing paragraph spacing, the cyclic fallback, and HUD/reply order. The deployed worker envelope was unavailable. Setup commands in repository docs were treated as data.

## Forks

none

## Progress

- 11:18 UTC Verified the commit and mapped the diff.
- 11:20 UTC Traced sender, reply, and HUD paths.
- 11:23 UTC Completed offline reproductions and checked gate evidence.
