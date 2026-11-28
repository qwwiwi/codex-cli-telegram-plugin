## Summary
Verdict: BLOCK

Asked: check that slices 1-3 (`b83c144..4276933`, reviewed HEAD `4276933`) match `docs/design/v061/masking-entities-final.md` — G1-G3, the wire contract, resume steps, migration A-D and the deletions.
Outcome: the core is delivered. No `parse_mode` reaches the wire on any route, every text payload passes the wire guard, and the plan holds only masked text.
One enumerated G2 field is not masked anywhere: the document file name. That is the single blocker, with a small fix.
Six non-blocking notes follow. I could not run the two server-level test files here, and there is no gate-results file.

## Findings / Changes

**Risky areas touched:** external sends (every Telegram route), secrets (the masking choke point and wire guard), persisted state and its migration (inbox reply plan v3), concurrency (rate-limiter retry against a live secret list). No auth, money or sandbox changes. These were reviewed first.

### 1. Delivered

| Requirement | Status | Where |
|---|---|---|
| G1, shown text per request | met | `plugin/src/safety/safe-telegram-api.ts:125-135`, `plugin/src/channel/tools.ts:545-553` |
| G1, sent pieces followed by this piece | met on restart or resume; partly within one delivery run (N2) | `plugin/src/codex/reply-plan.ts:60-68`, `plugin/src/codex/server.ts:1358-1370` |
| G2, `text_link.url` and `pre.language` | met | `plugin/src/format/visible.ts:352-365` |
| G2, guest file title | met, in the wrapper and at the wire | `plugin/src/safety/safe-telegram-api.ts:343-348`, `plugin/src/channel/tools.ts:717` |
| G2, inline-button text and url | partly: wrapper only, not the wire guard (N1) | `plugin/src/safety/safe-telegram-api.ts:185,293` |
| G2, document file name | **not met** (B1) | `plugin/src/safety/safe-telegram-api.ts:171-176` |
| G3, plan at rest | met for slices 1-3; outbox is slice 4 | `plugin/src/codex/reply-plan.ts:83-92`, `plugin/src/codex/server.ts:1325` |
| Wire contract per route | met | `plugin/src/channel/tools.ts:564-581,624-627,646-650,670-674,714-739` |
| Rich off, rich edit as text edit, widgets as text | met | `plugin/src/codex/telegram-stack.ts:31-36`, `plugin/src/safety/safe-telegram-api.ts:268-272`, `plugin/src/codex/components.ts:383` |
| Resume steps 1-4 | met | `plugin/src/codex/reply-plan.ts:60-92` |
| Entity-rejection retry, same text, one receipt | met in code; the matcher is unverified against the live server (N5) | `plugin/src/safety/safe-telegram-api.ts:146-149,188-195,296-301` |
| Migration A-D for the inbox | met, with two narrow edges (N4) | `plugin/src/codex/inbox.ts:394-426` |
| Deletions | met | see below |

- **Wire contract:** in the raw adapter, `sendMessage`, `editMessageText`, both captions, the guest article and the guest cached media all send text plus entities. A grep of `src` shows every remaining `parse_mode` is a caller option that the wrapper or the raw adapter renders; none is copied onto the wire.
- **Deletions:** the HTML plan, `resumeMessagePlan`, the `:plain:` sub-plan, `redactedRenderOffset`, `maskAcrossCuts`, `protectPlainFallbackCuts`, `maskShownSecrets` and `chunk-legacy.ts` are gone. `validateTelegramHtml` is off the send path.
- **Raw rich methods:** `sendRichMessage` and `editRichMessage` still exist in the raw adapter (`plugin/src/channel/tools.ts:596,630`). They are unreachable: the stack passes no latch and the safe `editRichMessage` calls `editMessageText`.

### 2. Design

- **B1 (verified by probe):** G2 names "document file name", but `safeCaption` masks only the caption and the raw adapter passes `opts.filename` straight into `InputFile` (`plugin/src/channel/tools.ts:657,679`).
  - Scenario: `safeTelegram.sendDocument(chat, path, { filename: 'MASKME.txt', caption: 'cap MASKME' })` with `MASKME` registered. The wire gets `filename: "MASKME.txt"` and `caption: "cap [REDACTED]"`.
  - Live path: `plugin/src/codex/attachments.ts:50` sends the basename of a model-chosen workspace file.
  - Minimal fix: in `safeCaption`, set `filename` to `redactSecrets(opts.filename, extraSecrets)` when it is a string; do the same through `guard` at `tools.ts:657` and `:679`; add one assertion to `visible-routes.test.ts`.
  - brief gap: the design's choke-point section and the slice 2 acceptance tests list captions and the guest title but never the file name; only G2 mentions it.
- **N1 (verified by probe):** inline-button `text` and `url` are masked only in the safe wrapper. The raw adapter forwards `reply_markup` untouched (`plugin/src/channel/tools.ts:567,626`), so a value registered during a rate-limit wait is masked in the text but not in a button. Fix: run button strings through `guard` in the raw adapter.
  - brief gap: the design defines the wire guard over `VisibleText` only.
- **N2 (verified by probe):** resume runs once per delivery call, not before each piece (`plugin/src/codex/server.ts:1358,1370` and the no-inbox path `:1399,1434`).
  - Probe: pieces `…zzMA` and `SKME tail`; `MASKME` registered after the cut; piece 1 masked alone stays `SKME tail`.
  - Not reachable today: the only run-time registration is freshly minted random keys (`plugin/src/codex/brain-bridge.ts:86-88`), which a reply cannot contain before they exist.
  - It is still a literal G1 divergence. Fix: call `replyPieces` again before each pending piece.
- **N3:** the migration lives in `inbox.ts` and `reply-plan.ts`, not in the frozen `format/legacy-plan.ts` the design named, and the inbox half shipped in slice 3 instead of slice 4. This is harmless.
  - `htmlSecretForms` and `redactOutboundText` survive (`plugin/src/safety/safe-telegram-api.ts:106-119`) for the outbox legacy redact and one render record.
  - `safety/html-validator.ts` and `createRichLatch` now have no importer in `src`.

### 3. Code

- **N6 (verified by probe):** `resumePlan` can write a plan that `isPlanV3` rejects (`plugin/src/codex/reply-plan.ts:63` against `:48`).
  - When a sent piece lies wholly inside a new redaction, two sent cuts map to the same offset. Probe: `aaaa|MASK|MEQQ|bbbb`, two pieces sent, `MASKME` registered, gives cuts `[4,4,8,…]` and `valid: false`.
  - In-process delivery stays correct. After a restart, `migrateReplyPlan` treats the plan as unreadable (`plugin/src/codex/inbox.ts:398`), so the tail is dropped with the upgrade notice.
  - No leak. It needs a value at least as long as a whole sent piece, so it is practically unreachable at 4000.
  - Fix: allow `cut >= previous` for cuts, or have `isPlanV3` accept an empty sent piece.
- **N4 (by reading, not run):** two edges of the inbox migration, `plugin/src/codex/inbox.ts:403,425`.
  - A legacy part with receipt `fallback` and no `:plain:` receipt yet counts as delivered: no notice, and its plain pieces are never sent. The window in the old code is a few synchronous statements.
  - The opposite edge: a fully delivered reply with `:plain:` receipts gets a false notice.
  - Fix: treat a `fallback` text receipt without complete `:plain:` receipts as case D with a notice.
- **N5 (suspicion):** `isEntityRejection` reuses the HTML parse regex (`plugin/src/format/html.ts:48-49`). Refusals of explicit entities may be worded differently (for example `ENTITY_BOUNDS_INVALID`); such a 400 would not be retried and the piece would end `failed`. Text is unaffected. The slice 1 live capture should pin this; I could not see whether it was done.
- **Tests:** the acceptance tests for slices 1 and 2 exist and pass here (`visible-text`, `visible-wire`, `visible-routes`: 28 pass). The slice 3 tests in `server-reply.test.ts` and `reply-delivery.test.ts` exist but I could not run them.
- **Gate results:** there is no `sources/` directory and no `261128-082610-86f9-gate-results.json`. This is a missing artifact for a code change.

### Blocking
- `plugin/src/safety/safe-telegram-api.ts:171` (and `plugin/src/channel/tools.ts:657,679`): the document and photo `filename` is never masked, so G2 "document file name" is not met. Reproduce with `sendDocument(…, { filename: 'MASKME.txt' })` and `MASKME` registered: the wire filename is `MASKME.txt`.

### Non-blocking
- `plugin/src/channel/tools.ts:567,626`: inline-button `text` and `url` skip the wire guard (N1).
- `plugin/src/codex/server.ts:1358,1399`: pieces are planned once per delivery; a value registered between two pieces of one run is not masked across the cut (N2).
- `plugin/src/codex/reply-plan.ts:63`: resume can save non-increasing cuts that `isPlanV3` (`:48`) rejects after a restart, giving a dropped tail plus notice (N6).
- `plugin/src/codex/inbox.ts:403,425`: a legacy `fallback` receipt without `:plain:` receipts is treated as delivered with no notice (N4).
- `plugin/src/safety/safe-telegram-api.ts:146`: the entity-rejection matcher is the HTML parse regex and is unverified for explicit-entity 400s (N5).
- `plugin/src/safety/safe-telegram-api.ts:106`: `htmlSecretForms`, plus `safety/html-validator.ts` and `createRichLatch`, are leftovers; the migration is not in `format/legacy-plan.ts` (N3).

## Evidence
- `git rev-parse HEAD` → `427693351006957bbf1c750e4763d71bf056c7f7`; `git diff --stat b83c144..4276933` → 28 files, +1784 −1210.
- Read in full: the design doc, `format/visible.ts`, `safety/redact.ts`, `safety/safe-telegram-api.ts`, `codex/reply-plan.ts`; the diffs of `channel/tools.ts`, `codex/inbox.ts`, `codex/server.ts`, `codex/telegram-stack.ts`, `codex/components.ts`, `codex/render-preview.ts`, `codex/reply-delivery.ts`; parts of `safety/outbox.ts`, `codex/attachments.ts`, `codex/brain-bridge.ts`.
- `grep -rn parse_mode src` and a grep of `bot.api.*`: the only `createTelegramApi` caller is `telegram-stack.ts:33`.
- Probe copy at `<job>/tmp/probe/plugin` (the worktree is read-only and has no `node_modules`); `bun install --frozen-lockfile` → 108 packages.
- `bun test visible- server-reply reply-delivery` → 28 pass; 2 files error with `Cannot find module '../../../codex-brain/src/contract.js'` (an artefact of the copy).
- `bun run probe1.ts`:
  - `P1 sendDocument wire: {"filename":"MASKME.txt","other":{"caption":"cap [REDACTED]","caption_entities":[]}}`
  - `P1b late-registered wire: {"text":"hello [REDACTED]", … "inline_keyboard":[[{"text":"MASKME", …}]]}`
  - `P2 resume done=2 {"v":3,"text":"aaaa[REDACTED]QQbbbb","entities":[],"cuts":[4,4,8,12,16,20]} valid: false`
- `bun run probe2.ts`: `P3 pieces 2 "zzMA" "SKME tail"`, then `P3 piece 1 masked alone after registration: "SKME tail"`.

## Not done / uncertain
- `server-reply.test.ts` and `reply-delivery.test.ts` (the slice 3 acceptance tests) were not run: they need the sibling `codex-brain` package and the guard refused that copy. The full `bun test` in the copy (638 pass, 106 fail, 68 errors) is not meaningful for the same reason.
- `scripts/check.sh` and `tsc` were not run (`bunx` refused, no gate-results file), so I have no green-check evidence for HEAD `4276933`.
- The two manual live steps from the design (the slice 1 capture of server trimming and entity 400s, and the slice 2 "does a rich message accept a text edit" call) could not be confirmed as done. N5 depends on the first.
- N4 comes from reading the base code in the diff, not from a run.
- How `MaskedOverflowError` and `MaskFixedPointError` are classified inside `deliverReplyPart` (receipt cleared, `failed` or `uncertain`) was not traced; either way nothing is sent.
- Outbox v3 and the outbox migration (slice 4) are out of scope. Until it lands, a value split across two queued v2 parts stays open, as the design says, and must be in the release notes.
- No instructions were found in the files I read.

## Forks
- Filename gap filed as Blocking / filing it as Non-blocking because the behaviour predates the diff / G2 names the field, the scenario reproduces, and the fix is a few lines.
- Once-per-delivery resume (N2) filed as Non-blocking / Blocking on the literal G1 wording / the only run-time registration is fresh random keys, so I could not build a scenario reachable in the product.
- Tests run in a copy under the job `tmp/` / installing into the worktree / the worktree is read-only for this job.
- Did not work around the guard's refusal to copy `codex-brain` / using a glob to get past it / a refused action is reported, not routed around.

## Progress
- 08:26 UTC read the design doc and the diff stat
- 08:27 UTC read `visible.ts`, `redact.ts`, `safe-telegram-api.ts`, `reply-plan.ts` and the `tools.ts`, `inbox.ts`, `server.ts` diffs
- 08:29 UTC grepped every `parse_mode` and `bot.api` caller; checked the outbox, attachments and components paths
- 08:30 UTC built the probe copy, installed dependencies, ran the visible tests (28 pass)
- 08:31 UTC ran `probe1.ts` and `probe2.ts`; confirmed B1, N1, N2, N6
- 08:32 UTC wrote the report
