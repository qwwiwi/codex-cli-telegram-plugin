## Summary

Verdict: BLOCK  
Risk areas include privacy masking, inbox migration, retry and resume state, and external Telegram sends and edits.  
Reviewed slices 1–3 in `b83c144..4276933`. G1–G3 each have a reproducible failure. Outbox v3 was excluded.

## Findings / Changes

### Delivered

- **Slice 1 partly met.** Tag, numeric-entity, and after-link masking passed. UTF-16 offsets and the astral-cut test passed. [visible.ts:287](plugin/src/format/visible.ts:287)
- **Slice 2 partly met.** Captions and guest results carry entities. Table-cell masking passed, and production wiring disables rich sends and widgets. The retry guard misses some metadata. `plugin/src/channel/tools.ts:564`, `plugin/src/codex/telegram-stack.ts:31`, `plugin/src/codex/components.ts:383`.
- **Slice 3 partly met.** The standard restart seam masks correctly. A simulated entity rejection retried identical text without entities. Migration and a second restart expose defects. `plugin/src/codex/reply-plan.ts:60`, `plugin/src/safety/safe-telegram-api.ts:189`.

### Design

G1 requires reply context on every attempt. The adapter guards one piece at a time. G2 also covers button text, button URLs, and document names. G3 requires masking before migrated or loaded plans are persisted.

### Code

- **High · G1 · `plugin/src/channel/tools.ts:1500,1536`.** With `MASKME` registered, send `'x '.repeat(1999) + 'MASKME tail'` through `reply`. The production splitters and masker produced `…MA` and `SKME tail`. Mask the whole rendered reply before cutting.
- **High · G1 · `plugin/src/codex/server.ts:1358,1370`.** Using the same input, register `MASKME` after piece 0 lands and before piece 1 sends or retries. The production planner and guard reproduced the same seam because the loop captured the pieces once. Recheck the sent suffix with the pending piece at each attempt.
- **High · G1 · `plugin/src/safety/redact.ts:302`.** Register `[REDACTED]` itself and send that placeholder. The fixed-point probe returned it unchanged. Reject residual registered matches even when replacement makes no edit.
- **High · G2 · `plugin/src/channel/tools.ts:567,626,657`.** A stub confirmed that a button containing `MASKME` survives registration after the safe wrapper, and `MASKME.txt` passes through with the value already registered. The adapter forwards both directly. Guard inline labels, URLs, and effective upload filenames on every attempt.
- **High · G3 · `plugin/src/codex/inbox.ts:72,87,410`.** Case C with `['MA', 'SKME tail']` and `text:0=sent` produced a plan containing `MASKME`, which the constructor saves. Mask and map cuts before the first write, including on v3 load.
- **High · `plugin/src/codex/reply-plan.ts:48,63`.** Resume that fixture with `MASKME` registered. The saved cuts become `[0,15]`. Simulating another restart before the next send discarded the tail via case D. Accept zero and repeated cuts for already-receipted pieces.
- **High · `plugin/src/channel/tools.ts:1042,1221`, `plugin/src/safety/safe-telegram-api.ts:272`.** Guest answers truncate oversized text and can retry `**body**` after sending `body`. A stub confirmed rich edits stop after one entity rejection. Preflight the rendered guest body and share the same-text retry.

### Blocking

plugin/src/channel/tools.ts:1500 — Mask before cutting tool replies.

plugin/src/codex/server.ts:1370 — Check reply seams on every attempt.

plugin/src/safety/redact.ts:302 — Fail closed on marker collisions.

plugin/src/channel/tools.ts:567 — Guard outbound metadata.

plugin/src/codex/inbox.ts:87 — Mask before persisting loaded plans.

plugin/src/codex/reply-plan.ts:48 — Preserve valid receipts across repeated restarts.

plugin/src/channel/tools.ts:1221 — Fix guest sizing and entity rejection retries.

### Non-blocking

plugin/src/format/visible.ts:496 — `'A\n\n' + ' '.repeat(4000) + 'B'` falls back to a document despite a valid cut at 4. Search for a viable boundary before falling back.

## Evidence

`git rev-parse HEAD` confirmed `427693351006957bbf1c750e4763d71bf056c7f7`. `git diff --check` passed. Bun ran 22 renderer and chunk tests successfully. In-memory Bun probes exercised the splitters, masker, migration, resume, and adapter inputs. The daemon gate-results artifact was absent.

## Not done / uncertain

Full suite and `tsc` are with the orchestrator. The preview suite could not load `zod`. Read-only and socket restrictions prevented disk-backed migration tests, loopback transport tests, and live Telegram checks. Capture a Telegram test-chat screenshot showing bold, a link, and an emoji at a cut. Live trimming, entity validation, and editing an existing rich message remain unverified.

## Forks

none

## Progress

- 08:26 UTC Read the design and verified the review range.
- 08:27 UTC Ran renderer tests and reproduced the seam, metadata, and migration failures.
- 08:29 UTC Confirmed same-text retry and checked gate evidence.
