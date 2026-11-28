# v0.6.1 outbound masking: entity-based delivery (Astra design)

Source: design job 261128-020727-eff3 (gpt-6.2-astra high), base f76084b. Second-family critique pending.

## Summary

Accept entity-based delivery for Tyrande, with two amendments. Mask the complete visible reply before making cuts, and repeat that check immediately before every transport attempt. Keep one durable record per logical reply so a change in chunk count cannot evict another reply or invalidate a receipt.

This report supplies the proposed English design for `docs/design/v061/masking-entities-astra.md`. The read-only worktree remains clean at `f76084b24cbc21ebaf8ea43fca1f7fe4597b2091`.

## Findings / Changes

**Verified at the base commit.** The current code detects a secret in link-label text, then masks a different string with destinations inserted. Resume reconstructs HTML seams, while plain fallback receipts live in encoded metadata. The safety wrapper runs outside a rate limiter that can sleep and retry the same captured payload. The outbox evicts its oldest item at capacity, removes items after retry exhaustion, and acknowledges enqueue even when persistence fails. The rejected branch `db67183` adds a further race by splicing at `indexOf(item)` after an await. Eviction can make that index `-1`, selecting an unrelated item. (`plugin/src/format/chunk.ts:99,170,322`, `plugin/src/codex/server.ts:1309,1457`, `plugin/src/codex/telegram-stack.ts:28`, `plugin/src/safety/rate-limited-telegram-api.ts:501,845`, `plugin/src/safety/outbox.ts:203,267,434`, `db67183:plugin/src/safety/outbox.ts`, `flushDue`.)

**Proposed delivery contract**

- **I1 — visible text.** At dispatch, no active registered value may occur in bridge-controlled visible text or be completed by appending the next piece of a logical reply. For edits, check both adjoining pieces. Registration takes effect at a serialized dispatch boundary. It cannot retract an already displayed value or an in-flight request. Disable link previews where external preview text would escape this guarantee.
- **I2 — persistence.** All bridge-owned outbound records, including ready inbox replies, plans, queue entries, side-effect snippets, generated documents, temporary files and diagnostic records, contain only masked content. Recheck decoded fields and joined pieces. A new registry epoch becomes active only after live outbound state has been scrubbed and durably switched over. Recover an interrupted transition before delivery resumes. Historical backups, arbitrary source files and Telegram history require separate guarantees.
- **I3 — delivery.** Every accepted reply has a durable owner until confirmed delivery or explicit resolution. Capacity applies backpressure before acceptance. Permanent failures and ambiguous outcomes retain a recoverable record. Telegram acceptance followed by a crash before receipt persistence makes automatic exactly-once delivery impossible.

**Data model and pipeline**

1. `render(input): VisibleText` yields `{text, entities}` in UTF-16 coordinates. Plain input stays literal. Parse supported HTML, Markdown and MarkdownV2 locally, decode escapes once, and render inline formatting inside table cells before laying out rows. A link contributes its label to `text` and its destination to `text_link.url`. Unsupported input takes a deterministic literal-text path or receives an explicit pre-send refusal.
2. `mask(visible, registry): MaskedText` finds overlapping literal matches over the whole string and retains existing pattern redaction. Record exact replacement intervals. Shift unaffected entities by cumulative deltas, clip style spans to surviving text, and discard links touching a replacement or carrying unsafe metadata. Validate nesting and bounds. Check the final text again, including replacement boundaries and the marker itself. Use a verified alternative marker or hold delivery if validation fails. Define registration explicitly for short values: the current redactor silently skips values under four units. (`plugin/src/safety/redact.ts:291`)
3. `cut(masked, limit): Piece[]` prefers paragraph or line boundaries and cuts only between Unicode scalars. Intersect each entity with the piece and subtract the piece start. Enforce 4096 UTF-16 units for text and 1024 for captions **after** masking. Concatenating pieces must reproduce the masked text exactly, including whitespace. Use a masked text document if Telegram cannot represent a whitespace-only reply losslessly.
4. Persist `ReplyV3` with stable reply ID, route/topic, revision, registry epoch, ordered masked pieces, receipt IDs and states, retry time, and first/last delivery effects. The outbox references the reply ID. Immediately before each raw request, after pacing or retry waits, reload the revision and check the current epoch. Join the actual confirmed prefix with pending text. If sent `MA` plus pending `SKME tail` now matches a registered value, replace only `SKME` with a safe marker, retain ` tail`, and recut only pending text. Persist before dispatch. Preserve confirmed receipt identity even when its stored display copy needs scrubbing. If the true boundary cannot be recovered, hold the reply. Never infer a sent boundary from a diff of two redacted strings.
5. Serialize queue mutations by stable ID and revision. A split changes the pending pieces inside one reply. Persist the attempt before HTTP and the receipt before advancing. A 429 reschedules the same reply. A crash in `sending` becomes `uncertain` and blocks dependent pieces. Preserve chat FIFO, quote and question on the first piece, and Brain completion on the last. Make receipt-driven effects idempotent.

**Transport decisions.** The entity fields below are the proposed wire contract. Local source verifies the existing method and nesting for each route. Installed declarations were unavailable for independent type verification.

| Route | Proposed behavior |
|---|---|
| `sendMessage`, `editMessageText` | Send `text` and `entities`, omit `parse_mode`. An oversized edit returns a local size error and preserves the original message. On a definite entity-validation rejection, retry the identical masked text with formatting removed. |
| `sendPhoto`, `sendDocument`, caption edits | Use `caption_entities`. For ordinary sends, put caption overflow in receipted continuation messages. Generate `reply.txt` from the final masked buffer using a safe filename. Treat caller-provided attachments separately: a safe caption cannot certify pixels, embedded text or document metadata. Refuse opaque content when the display guarantee must cover it. |
| `answerGuestQuery` | Article text uses `input_message_content.entities`. Cached photo/document results use result-level `caption_entities`. Mask the public title and check the entire answer before staging a file. Return an explicit oversize result before staging or consuming the one-shot query. Preserve an ambiguous answer for reconciliation. |
| Rich sends, rich edits and tables | The repository sends `rich_message.markdown` for both operations. Render tables locally and deliver ordinary text entities. A legacy rich edit whose target cannot accept ordinary text receives an explicit refusal. Native table layout is sacrificed. |
| `sendWidget` and HTML components | The local wire contract takes executable `html` and a caption. A source scan cannot establish what a script will display. Render structured component data into a complete text equivalent and mask that result. Refuse arbitrary HTML lacking such an equivalent. Apply the same field policy to keyboards, placeholders, URLs and filenames before persistence or transport. |

**Migration.** Before enabling workers, import saved HTML arrays, URI-encoded plain fallback subplans, pre-plan `text:N` receipts and both unversioned and v2 outbox entries. Decode each slot according to its actual delivery format, including historical URL expansion only where a plain fallback actually used it. Map `rich`, `text:document`, `text:N` and `:plain:N` receipts before recutting. A parent `fallback` delegates to its children. Preserve uncertain attempts, routes, ordering, retry times and effect keys. Convert the ready reply itself, which is persisted separately from `textPlan`. Commit a versioned, restart-idempotent migration before dispatch. Missing boundaries, corrupt metadata and ambiguous legacy grouping remain explicit blocked records. Avoid raw backup copies and cleanup-by-starting-empty. (`plugin/src/codex/inbox.ts:246,279`, `plugin/src/codex/server.ts:1313,1365,1416`, `plugin/src/safety/outbox.ts:318,381`)

**Implementation slices and acceptance tests**

| Slice | Acceptance test |
|---|---|
| 1. Visible renderer, masker and cutter | Render `MA<b>SK</b>ME`, an inline-formatted table cell, and a secret spanning a link label and following text. Assert the same masked visible result. Exercise astral characters at both limits, marker collisions and entity offsets after expansion. |
| 2. Transport adapters | Capture raw requests for sends, edits, guest articles, cached media, documents and component fallback. Assert field placement, identical masked fallback text and safe document bytes. An oversized guest caption causes zero staging calls. An executable widget causes zero raw widget calls. |
| 3. Durable delivery and epoch changes | Confirm the first piece, pause a retry, register a value spanning the cut, then restart. Assert no completion of that value, no resend of the confirmed piece and exact preservation of the unrelated tail. Repeat with a crash between HTTP and receipt persistence and assert `uncertain`. |
| 4. Migration and queue concurrency | Load legacy mixed HTML/plain receipts and a v2 item whose masked body grows beyond 4096. Pause flush, enqueue another reply at capacity, then resume. Verify all accepted reply IDs, delivery order and first/last effects. Interrupt and repeat migration. Inject a failed durable write and assert no successful admission. |

## Evidence

- `git rev-parse HEAD` returned `f76084b24cbc21ebaf8ea43fca1f7fe4597b2091`. `git rev-parse --verify tyrande/v061-masking` returned `db67183d763a6229557b0aa319e4a173a40c56f0`. Final `git status --porcelain=v1` produced no output.
- Opened the local transport implementations for ordinary and rich sends/edits, widget HTML, media and nested guest results. Opened the component fallback and generated-document writer. (`plugin/src/channel/tools.ts:530,556,579,593,616,668`, `plugin/src/format/rich.ts:139`, `plugin/src/channel/widget.ts:13`, `plugin/src/codex/components.ts:199,374`, `plugin/src/codex/server.ts:279`)
- Read the receipt state machine and inspected the rejected branch with `git diff` and `git show`. Its fixtures cover rich-table joins and masked outbox expansion. These were source inspections, not executed tests. (`plugin/src/codex/reply-delivery.ts:11`, `db67183:plugin/tests/codex/masking-hardening.test.ts:38,86`)
- Source comments and tool-description strings included operational instructions. They were treated as repository data. No subagents, network calls or external messages were used.

## Not done / uncertain

The sandbox prevented writing `docs/design/v061/masking-entities-astra.md` or committing it. The prior job report was outside the permitted directories, so its findings came from the supplied summary. No `plugin/node_modules` or saved provider docs were present. Exact outbound typings, rich-to-ordinary edit compatibility and client rendering remain unverified. No tests or browser checks ran. For visual acceptance, capture a Telegram message containing a formatted table fallback, a masked link-label boundary and an emoji at a chunk cut, alongside its captured wire payload.

## Forks

- Entity text for rich tables / native rich Markdown / local rendering gives the masker the exact transmitted text.
- Structured text fallback for widgets / scanning executable HTML / script-generated display cannot be established by a source scan.
- One durable record per logical reply / queue entries per chunk / resizing a reply must preserve capacity and receipt identity.
- Explicit refusal for oversized one-shot answers / truncation / the caller can revise the answer before the query is consumed.
- Hold ambiguous deliveries / automatic replay / remote acceptance may precede the local receipt.

## Progress

- 02:07 UTC Verified base and reference commits, workspace state and available local sources.
- 02:07 UTC Traced formatting, saved plans, receipt handling and outbox mutation.
- 02:08 UTC Checked transport payloads, component fallback, document generation and retry ordering.
- 02:08 UTC Compared the rejected branch, checked the clean worktree and assembled the design and acceptance cases.
