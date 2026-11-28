# v0.6.1 outbound masking: entity-based delivery (final design)

Status: final design, no product code. Base `05d58b8`. Supersedes `masking-entities-astra.md` (Astra draft).
Second-family critique: job 261128-070737-3dfc (Fable 5.2). Line references are to the base commit.

## 1. Verdict on the draft

**Accept the core idea, cut about half of the scope.**

The draft is right about the cause and the cure. Four review rounds failed because the bridge masks markup
(HTML, Markdown) while Telegram shows something else. Sending `text` + `entities` removes the gap: the string
we mask is, character for character, the string Telegram shows. Formatting travels beside the text as offsets
and can no longer hide, split or re-join a value.

The draft is wrong about size. It bundles a delivery-reliability rework (a new `ReplyV3` store, registry
epochs, backpressure, "never drop", reconciliation of ambiguous sends) into a masking fix. None of that closes
a masking bypass, and its four slices are each a project. This document keeps what closes bypasses and defers
the rest (section 9).

One point the draft does not make, and the whole simplification rests on it:

> With entities, our local parser does **not** have to agree with Telegram's parser. If our HTML parser
> reads a tag differently, the reader gets different **formatting**, never different **text**. A parser bug
> costs bold, not a secret. So the parser can be small and strict, and "unsupported input" simply stays
> literal text.

## 2. Wire contract: what was checked

**Verified** against the installed types: `grammy@1.48.0`, `@grammyjs/types@5.2.0`
(`plugin/node_modules/@grammyjs/types/{methods,inline,rich,message}.d.ts`), after
`bun install --frozen-lockfile`. A probe file with 10 positive and 4 negative (`@ts-expect-error`)
assignments compiles with `tsc --strict` (exit 0), so both "accepts" and "does not accept" are type-proven.

| Route (bridge call site) | Entity field in the types | Result |
|---|---|---|
| `sendMessage` (`tools.ts:530`) | `entities?: MessageEntity[]` (`methods.d.ts:96`) | accepts |
| `editMessageText` with `text` (`tools.ts:593`) | `entities?` (`methods.d.ts:1790`) | accepts |
| `sendPhoto`, `sendDocument` (`tools.ts:611,631`) | `caption_entities?` (`methods.d.ts:262,393`) | accepts |
| `editMessageCaption` (not called today) | `caption_entities?` | accepts |
| `answerGuestQuery`, text (`tools.ts:692`) | `result: InlineQueryResult`; article → `input_message_content.entities` (`inline.d.ts:572`) | accepts |
| `answerGuestQuery`, file (`tools.ts:678`) | cached photo/document → result-level `caption_entities` (`inline.d.ts:401,483`) | accepts |
| `sendRichMessage` (`tools.ts:556`) | `rich_message: InputRichMessage` = `blocks` \| `html` \| `markdown` (`rich.d.ts:353`) | **no entity form** |
| `editMessageText` with `rich_message` (`tools.ts:599`) | same object | **no entity form** |
| `sendWidget` (`tools.ts:579`) | `html` is code; only `caption_entities` (`methods.d.ts:614`) | caption only |

Corrections and additions to the draft:

- The draft could not open the types ("installed declarations were unavailable"). Its proposed field
  placement is confirmed in every row. No row of its transport table is wrong on the wire shape.
- `answerGuestQuery` takes `{ guest_query_id, result }` with **one** `InlineQueryResult`
  (`methods.d.ts:1557`), not the `results[]` array of `answerInlineQuery`. The bridge does not call
  `answerInlineQuery`. An article result has no `caption_entities` (negative probe).
- `editMessageText` takes `text` **or** `rich_message` (`methods.d.ts:1776-1797`, "edit text, rich and game
  messages"). The types do not say whether a message sent as rich accepts a later `text` edit: **unverified**,
  needs one live call (section 8).
- `InputRichMessage.blocks` is a structured form of a rich message (typed table cells, typed rich text). It is
  the only sound way back to native tables later (section 9). Not used in v0.6.1.
- The comment at `tools.ts:512` ("grammY has no typed sendRichMessage") is stale: the installed types have
  `sendRichMessage`, `sendWidget` and `rich_message` on edit. No action in this release.
- `sendMessageDraft` / `sendRichMessageDraft` exist in the types; the bridge does not call them.

**Inferred, not verified here** (Bot API server behaviour, no network in this job): entity offsets are UTF-16
code units; the server trims leading and trailing whitespace and shifts entities; a malformed entity list is
answered with a 400. Slice 1 pins these with one live capture (section 8).

## 3. Guarantee and threat model

Who we defend against: the model's own output. It may print a registered value by accident, or wrap it in
formatting because a prompt injection told it to. We do not defend against an attacker with code execution
in the bridge.

- **G1 (shown text).** At the moment of each HTTP request, no registered value of 4+ UTF-16 units and no
  pattern-rule match occurs in the text Telegram will show for that request, nor in the text formed by the
  already-sent pieces of the same reply followed by this piece.
- **G2 (hidden fields).** The same holds for every string field that rides with the text: `text_link.url`,
  `pre.language`, inline-button `text` and `url`, guest file title, document file name.
- **G3 (at rest).** The delivery plan of a reply and every outbox item hold only masked text. They are
  re-masked whenever they are loaded.

Not promised: retracting a message sent before a value was registered; content of files the caller attaches;
the content of a third-party page in a link preview; text sent by code that calls `bot.api` directly
(section 10).

## 4. Design

One data type, three pure functions, one choke point.

```ts
interface VisibleText { text: string; entities: Entity[] }   // offsets in UTF-16 units, as on the wire
type Entity = { type: 'bold'|'italic'|'underline'|'strikethrough'|'spoiler'|'code'|'blockquote'
                     |'expandable_blockquote'; offset: number; length: number }
            | { type: 'pre'; offset: number; length: number; language?: string }
            | { type: 'text_link'; offset: number; length: number; url: string }
```

**`render(source, format) → VisibleText`** (new `format/visible.ts`).
`format` is `'HTML' | 'MarkdownV2' | undefined`, exactly the `parse_mode` callers pass today, so **no caller
changes**. Plain text is literal. HTML reuses the tokenizer already in `format/chunk.ts:54` (supported tags,
the four named entities, numeric entities): text tokens append to `text`, tags open and close entities,
`<a href>` becomes `text_link`, `<br>` is `\n`. MarkdownV2 gets a small strict parser. Anything the parser
does not recognise, and any input that fails to parse, is emitted as literal text. There is no refusal path.
Owner replies keep the existing chain Markdown → `markdownToTelegramHtml` → `render(html, 'HTML')`; that
renderer already turns tables into aligned `<pre>` blocks (`format/html.ts:148`).

**`mask(visible, secrets) → VisibleText`** (same file; `safety/redact.ts` gains `redactWithEdits`).
`redactSecrets` already applies its rules one after another. Each pass is changed to report its edits
`{ at, removed, inserted }`; `redactSecrets` stays as a thin wrapper with identical output (its current tests
are the guard). `mask` runs the passes on `text` and after each pass moves the entities through that pass's
edits: an entity before an edit shifts, an entity overlapping an edit is clipped to the surviving text, a
`text_link` overlapping an edit is dropped (its label is no longer what the link said), an empty entity is
dropped. Then G2: a `text_link` whose `url` changes under `redactSecrets` is dropped; a `pre.language` that
is not `^[\w+#.-]{1,32}$` or changes under redaction is removed. Last, a fixed-point check: mask the result
again; if it still changes after 3 passes (a value that overlaps the marker), throw a pre-send error and send
nothing. No interval is ever inferred from a diff of two strings.

**`cut(visible, limit) → VisibleText[]`**. Same boundary preference as today (paragraph, line, hard cut),
never inside a surrogate pair. Each entity is intersected with the piece and rebased. Limits apply **after**
masking: 4000 preferred, 4096 hard, 1024 for captions. Joining the pieces' texts gives back the input text
exactly. A piece is never whitespace-only (the cut moves forward); a reply that cannot be cut that way goes
as the masked `reply.txt` document, as today (`PreformattedDocumentError`).

**Choke point.** `createSafeTelegramApi` (`safety/safe-telegram-api.ts:143`) keeps its signature. Inside,
`sendMessage`, `editMessageText`, `answerGuestQuery`, `sendPhoto`, `sendDocument` and the `sendWidget`
caption do `mask(render(text, parse_mode))` and pass `{ text, entities }` down with `parse_mode` removed.
`validateTelegramHtml`, `htmlSecretForms`, the "secret in visible text" downgrade and the escaped-form
matching are deleted from this path: there is no HTML on the wire to validate or escape.

**Wire guard.** The safe wrapper sits *outside* the rate limiter (`codex/telegram-stack.ts:28-33`), and the
limiter can sleep and retry the payload it captured (`rate-limited-telegram-api.ts:498-501`). The secret list
is a live array (turn keys are appended at run time, `server.ts:268`). So `createTelegramApi` takes one more
argument, `guard: (v: VisibleText) => VisibleText`, and calls it on every text-bearing payload immediately
before `bot.api.*`. The guard is the same `mask` (idempotent, cheap). If it pushes a piece past the hard
limit it throws the existing `MaskedOverflowError` (a pre-send error callers already handle). This replaces
the draft's registry epochs.

**Entity rejection.** If Telegram answers a definite 400 about entities, the same masked `text` is sent once
more with `entities: []`. Same text, same length, same receipt key. This replaces today's
HTML → plain-fallback sub-plan (`:plain:N` receipts, URL expansion, `maskAcrossCuts`,
`protectPlainFallbackCuts`).

### Reply plan (inbox)

Today the plan is `textPlan: string[]` of self-balanced HTML parts plus a URI-encoded metadata entry
(`server.ts:1309-1340`), and resume rebuilds HTML seams (`chunk.ts:322`). New shape, in the same inbox slot:

```ts
interface PlanV3 { v: 3; text: string; entities: Entity[]; cuts: number[] }  // cuts[i] = end of piece i
```

The plan stores the **whole masked reply once** plus cut positions. Receipts stay where they are
(`delivery['text:N']`, `PartStatus` unchanged, `deliverReplyPart` unchanged).

Resume, every time delivery starts or continues:

1. `done` = number of leading pieces that have any receipt. `B = cuts[done-1]` (0 if none).
2. `masked = mask({text, entities})` with the current secret list, keeping the edits.
3. Map `cuts[0..done-1]` through the edits. A cut that falls inside an edit maps to the **start** of the
   replacement, so the whole marker lands in the pending part. Example: sent `…MA`, pending `SKME tail`,
   value `MASKME` registered meanwhile → stored text `…[REDACTED] tail`, sent cut before the marker, the
   next piece starts with `[REDACTED] tail`. `SKME` is never sent.
4. Drop the cuts after `done`, re-cut `masked` from the mapped `B`, save, send pending pieces in order.

Sent pieces are never renumbered or resent. Their stored text is the masked form (G3) and may differ from
what Telegram still shows; it is context for step 3, not a record of the display.

### Outbox

One item per reply instead of one per part (`safety/outbox.ts:49`):

```ts
interface OutboxItemV3 { v: 3; id; chatId; plan: PlanV3; sent: number; opts; notBefore; attempts;
                         question?; brainKey?; origin?; document?: true }
```

`flushDue` runs the same four resume steps on `item.plan` before each send, sends piece `sent`, increments
and persists. Because a reply is one item, re-cutting cannot change the queue length, so it cannot evict
another reply, and the "run of parts" guessing in `migrateLegacy` is no longer needed for new items.
Capacity, max-attempts and 429 handling stay exactly as they are (section 9).

## 5. Judgement on every amendment and fork of the draft

| Draft item | Verdict | Reason |
|---|---|---|
| Amendment: mask the whole visible reply before cutting | **Accept** | Closes cut-splits-value in one place. |
| Amendment: re-check before every transport attempt | **Amend** | Yes, but as the idempotent wire guard. No epochs, no revision reload. |
| Amendment: one durable record per logical reply | **Amend** | Accept as `PlanV3` in the inbox and one outbox item per reply. Reject a new `ReplyV3` store. |
| I1 visible text, incl. next-piece completion | **Accept** | It is G1. |
| I1: disable link previews | **Reject** | A preview shows a third-party page, not bridge text; the URL itself is masked text. The bridge sets no preview options today. |
| I2: all outbound records masked, incl. temp files, diagnostics, side snippets | **Amend** | Scope to plan + outbox (G3). The rest is an audit, not this fix (section 10). |
| I2: registry epoch, scrub-and-switch transition | **Reject** | Masking is idempotent; re-masking on load and at the wire gives the same safety with no state machine. |
| I3: durable owner, backpressure, never drop, reconcile | **Reject for v0.6.1** | Delivery reliability, not masking. No bypass depends on it. Separate proposal. |
| Step 1 render: HTML, Markdown and MarkdownV2 parsers; refusal for unsupported input | **Amend** | HTML (existing tokenizer) and MarkdownV2 only; Markdown already goes through HTML. Unknown input is literal text, never a refusal. |
| Step 1: render inline formatting inside table cells | **Reject** | Tables stay `<pre>` (`tableToPre`); cell formatting is flattened. Keeps one code path. |
| Step 2 mask: exact intervals, clip styles, drop touched links, check metadata | **Accept** | Implemented as per-pass edits. |
| Step 2: alternative marker on collision, or hold | **Amend** | Fixed-point check, then fail closed with a pre-send error. No second marker. |
| Step 2: define short values | **Accept** | Values under 4 units stay ignored (`redact.ts:291`); boot logs the *name* of any such variable once. |
| Step 3 cut after masking, exact join, document for whitespace | **Accept** | |
| Step 4 `ReplyV3` (revision, epoch, per-piece states, effects) | **Amend** | `PlanV3` + existing receipts. Boundary rule ("mask only the pending side") accepted verbatim. |
| Step 4: never infer a boundary from a diff | **Accept** | `redactedRenderOffset` (Myers diff, `chunk.ts:340`) is deleted with the HTML plan. |
| Step 5 serialized mutations, attempt-before-HTTP, `uncertain` | **No new work** | `deliverReplyPart` already does this (`reply-delivery.ts:11`). |
| Transport: send/edit with entities, retry without formatting on rejection | **Accept** | |
| Transport: oversized edit → local error, original kept | **Accept** | Already the natural result of `MaskedOverflowError`. |
| Transport: caption overflow → receipted continuation messages | **Reject** | Same rule as text: if masking pushed it over 1024, refuse pre-send. |
| Transport: refuse opaque attachments | **Reject** | The bridge never inspected file bytes; out of G1. Listed as residual. |
| Transport: guest answer, check before staging, explicit oversize | **Accept** | Mask and measure before the staging upload. |
| Transport: rich sends → local render, native tables given up | **Accept** | No entity form exists (section 2). |
| Transport: legacy rich edit → explicit refusal | **Amend** | Try a `text` + `entities` edit first; refuse only on a 400. |
| Transport: widgets → text equivalent | **Accept** | Section 6. |
| Migration: import every legacy shape, exact URL-expansion replay, blocked records | **Amend** | Four bounded cases (section 7). |
| Fork: entity text for tables over native rich Markdown | **Accept** | |
| Fork: text fallback for widgets over scanning HTML | **Accept** | |
| Fork: one record per reply over per-chunk queue entries | **Accept** (as above) | |
| Fork: explicit refusal for oversized one-shot answers over truncation | **Accept** | |
| Fork: hold ambiguous deliveries over replay | **Accept** | Existing behaviour, no work. |

Draft facts about the base that were re-checked and hold: `maskShownSecrets` detects on label text but masks
the link-expanded string (`chunk.ts:170-176`); the outbox drops the oldest item at capacity, drops after max
attempts and swallows a failed write (`outbox.ts:203-212`, `267-276`, `434-448`); the safe wrapper is outside
the rate limiter (`telegram-stack.ts:28`).

## 6. What we deliberately give up

| Given up | What the user sees | Why |
|---|---|---|
| Native rich tables | A table is a monospace block with aligned columns. Wide tables wrap on a phone. Bold or links inside cells are shown as plain text. | A rich message is markup that Telegram renders; there is no text-plus-offsets form. |
| Other rich-only Markdown: formulas, task lists, `<details>`, footnotes | Formula as its source text, task list as lines with `[ ]` / `[x]`, `<details>` tags as literal text, footnote marks as `[^1]` text. | Same. `needsRichMarkdown` (`rich.ts:214`) no longer routes anything to rich. |
| HTML widgets (`send_component`) | A chart, graph or card arrives as its text version (numbered lines, caption text) instead of an interactive widget. | Widget HTML is a program; what it shows cannot be read from its source. The text version already exists (`componentFallbackText`, `components.ts:199`). |
| HTML → plain fallback with `label (url)` expansion | Nothing in the normal case. If Telegram rejects the entities, the message arrives unformatted and link targets are lost. | The fallback is the same text, so it can never differ from what was masked. |
| A link whose label or URL held a value | Label text with the mask, not clickable. | A masked label no longer describes its target. |
| The `richMessages` config block | No effect; the bridge logs once that it is ignored. | Kept parsed so existing configs load. |

How rich is switched off: `createTelegramStack` stops passing a rich latch. The safe wrapper already answers
`{ fallback: true }` without a latch (`safe-telegram-api.ts:229`) and every caller already continues on the
text path. `editRichMessage` in the safe wrapper becomes a `text` + `entities` edit.

## 7. Migration (bounded)

There is at most **one** saved reply plan (the inbox's single `active` entry, `inbox.ts:273`) and at most 200
outbox items. Migration runs once at load, before any send, writes `v: 3`, and is a no-op on a second run.
Legacy helpers move to one frozen file, `format/legacy-plan.ts`, with no other importers.

Inbox plan, decided by its receipts:

| Case | Rule |
|---|---|
| A. No `text:*` receipt | Delete `textPlan`. The reply is planned fresh as `PlanV3`. (Normal case.) |
| B. Every part has a receipt | Nothing pending. Delete `textPlan`, keep receipts. |
| C. Some parts have receipts, no `:plain:` receipt, saved parts non-empty | Each saved part is self-balanced HTML: `render` each, concatenate texts and shifted entities, `cuts` = running lengths. Receipts keep their indexes. Then normal resume. |
| D. Anything else: a `:plain:` receipt, a blanked `''` slot, receipts without a plan, unreadable metadata | Mark pending text keys `uncertain` (never auto-sent), delete `textPlan`, and send the owner one notice: «Часть ответа могла не дойти после обновления. Попроси повторить.» |

`rich` and `text:document` receipts are untouched: `sent` stays sent, `sending` becomes `uncertain` as today.

Outbox: the existing `migrateLegacy` (unversioned → v2) runs first, unchanged. Then v2 → v3: consecutive
same-chat items with identical send options, where only the first carries a quote or question, form one
reply (the rule `migrateLegacy` already uses). Each part is rendered by its own `parse_mode`, concatenated
into one `PlanV3` with `sent: 0`; `notBefore` and `attempts` take the group maximum; `brainKey` comes from
the last part, `question`/`origin`/quote from the first. A `document` item becomes a one-piece plan.

Case D trades a possible lost tail of one reply, once, for deleting the URL-expansion replay, the Myers
offset mapping and the pre-plan chunker from the live path. It needs a bridge stopped mid-fallback at the
moment of upgrade.

## 8. Slices (one coder, four slices)

Each slice is mergeable alone and names the bypass its acceptance test closes.

| # | Slice | Acceptance test (must fail on base, pass after) | Bypass closed |
|---|---|---|---|
| 1 | `VisibleText`: `render`, `redactWithEdits`, `mask`, `cut`. Safe wrapper sends `text` + `entities` for `sendMessage` / `editMessageText`; raw adapter forwards `entities`. | Through the real stack with a capturing transport: `MA<b>SK</b>ME`, `MA&#83;KME`, `<a href="https://x/?k=MASKME">MA</a>SKME`, `Bearer <i>tok…</i>`. Assert: captured `text` has no value, no `parse_mode`, no `text_link` carries the value, every entity is in bounds. Property test: for random HTML, joined `cut` pieces equal the masked text; an astral character at 4096 is not split. | Markup inside a value; numeric entities; value in a hidden URL; label-vs-destination mismatch. |
| 2 | Remaining routes: captions, guest article and cached media, rich off (no latch), `editRichMessage` as text edit, widgets always text, wire guard in `createTelegramApi`. | (a) A value appended to the secret list while the rate limiter sleeps before a retry: the retried request is masked. (b) Guest answer with a formatted value: `input_message_content.entities` set, no `parse_mode`, value absent; a caption that masking pushes over 1024 causes zero staging uploads. (c) A Markdown table whose cell is `MA**SK**ME`: zero `sendRichMessage` calls, one `sendMessage`, value absent. (d) `send_component` with data fields `MA` + `SKME`: zero `sendWidget` calls. | Registration during a rate-limit wait; guest route; rich table join; widget display. |
| 3 | `PlanV3` in the inbox, resume steps 1-4, entity-rejection retry. Delete the HTML plan, `resumeMessagePlan`, the `:plain:` sub-plan. | Send piece 0 ending in `MA`, stop, register `MASKME`, restart: piece 0 is not resent, the next request starts with `[REDACTED]`, the unrelated tail is byte-identical, the saved plan file does not contain `SKME`. Second test: a 400 on entities → one more request with the same `text` and no entities, one receipt. | Value completed across two messages; unmasked plan at rest; fallback text differing from masked text. |
| 4 | Outbox v3 (one item per reply) and both migrations (section 7). | Table test with one fixture per case A-D and a v2 outbox fixture (two HTML parts with a value across the cut, plus one whose masked body grows past 4096). Assert the resulting plans, receipts and notice; run the migration twice and assert the second run changes no byte; the outbox file after load contains no value. Queue test: re-cutting a reply at capacity does not evict another reply. | Legacy records leaking after upgrade; re-cut evicting a neighbour. |

Slice 1 also carries one manual step, recorded in the PR: send a captured payload with a bold span, a link
and an emoji at a cut to a test chat and confirm the three inferred server behaviours of section 2. Slice 2
carries one live call for the open question "does a rich message accept a `text` edit".

Order matters only for 3 before 4. If slice 4 slips, the release still ships 1-3 with the outbox left on v2
through the entity path (each v2 part is rendered by its `parse_mode` and masked at the wire); the
cross-part case in the outbox then stays open and must be listed in the release notes.

## 9. Deferred, on purpose

- Outbox capacity eviction, drop after max attempts, swallowed write errors, exactly-once after a crash
  between HTTP and receipt. Real issues, old ones, not masking. Own design.
- Native tables via `rich_message.blocks`: build blocks locally, mask every text leaf and the reading-order
  join. Sound in principle (typed text, no markup), a renderer of its own in practice.
- Widgets per template, once a template can prove its text equivalent.

## 10. Residual risks

1. **Direct `bot.api` callers bypass the choke point.** The Context HUD (`status/context-hud.ts:704,764`),
   callback-query toasts, bot command lists and topic names do not pass the safe wrapper. They redact on
   their own before rendering. Not changed here; an inventory test with an allow-list is a cheap follow-up.
2. **Values shorter than 4 units are never masked.** Unchanged policy, now logged at boot by name.
3. **Adjacency we do not model.** Two separate replies, a reply and a status card, or a caption and a file
   name can each hold half of a value. G1 covers pieces of one reply only.
4. **Sent before registered.** A value shown before it was registered stays in the chat. The stored copy is
   scrubbed; the message is not edited.
5. **Encodings.** A value printed as base64, hex, reversed, with zero-width characters or homoglyphs is a
   different string and passes. Entity delivery removes *formatting* tricks, not *encoding* tricks.
6. **Attached files.** Bytes, images and document metadata supplied by the caller are not inspected.
7. **Server behaviour is inferred.** Trimming and entity validation are assumed from the Bot API
   description, to be pinned by the slice 1 capture. A surprise costs formatting or a 400 (handled by the
   no-entities retry), not a leak: the text field is the same either way.
8. **Edit of an old rich message** may be refused by Telegram; the tool then returns an explicit error.
9. **Formatting drift.** The local HTML and MarkdownV2 parsers are stricter than Telegram's. Some messages
   that rendered formatted before will show literal `<` or `*`. Visible, harmless, fixable case by case.
10. **Case D of the migration** can leave one reply incomplete, with a notice.
11. **Stored reply source.** The inbox keeps the model's reply (`outcome.reply`) from which plans are made.
    Whether it is masked at `complete()` was not traced in this review; G3 covers the plan and the outbox.
