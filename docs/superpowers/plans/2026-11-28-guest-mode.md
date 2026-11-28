# Telegram Guest Mode Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans to implement this plan task by task.

**Goal:** Answer Telegram guest queries from the owner and approved members in isolated, one-shot Codex turns.

**Architecture:** Register a guest update handler in the Codex bridge and route approved text to the existing public lane, with the guest backend, a dedicated folder, and ephemeral threads. A strict guest registry prevents duplicate admissions and claims.

**Tech stack:** Bun, TypeScript, grammY, Telegram Bot API, Codex app-server.

**Spec:** [Guest Mode design](../../design/multiuser-guest-spec.md#a-guest-mode-answers), limited to the approved owner/member audience.

## Global constraints

- Require multi-user isolation and the existing Guest Mode enable flag. Keep publicly configured tool access out of mention turns.
- Authenticated human sender only. Owner and active members can summon the bot. Recheck at dispatch, turn start and reply.
- Text only, no history, no owner memory or tools. Interrupt at 120 seconds. One redacted answer of at most 4096 characters.

## Review focus

- Spoofed sender attribution, revoked access while a turn runs, and unsafe or unavailable guest backends.
- Concurrent duplicates and ambiguous network failures.
- Prompt framing of quoted content and the UTF-16 answer length boundary.

## Implementation

- [x] Add grammY handler integration tests in `plugin/tests/codex/guest-intake.test.ts`. Exercise denied identities, revocation, no backend fallback, duplicates, timeout, and redacted output.
- [x] Add a thread RPC test in `plugin/tests/codex/session-public.test.ts`. Assert an ephemeral thread starts without resuming the supplied stale thread ID and retains public isolation checks.
- [x] Run the focused tests and record the expected red failures.
- [x] Implement `registerGuestIntake(bot, deps)` in `plugin/src/codex/guest-intake.ts`. Validate authenticated sender, frame text and quote, admit the query once, and claim immediately before the one-shot Telegram API call.
- [x] Extend `public-lane.ts` and `session.ts` to share scheduling and cancellation while bypassing regular chat history. Carry cancellation to the Telegram rate limiter and wire the handler in `server.ts`.
- [x] Document the configuration and operational check, including `supports_guest_queries` in doctor output.
- [ ] Run focused and complete checks, review the diff and commit. Deployment verification uses a live mention in a chat where the bot is absent.

The implementation uses the existing JSON flag to opt in. A dedicated mention app-server uses the guest isolation checks and a bridge-managed catalog for GPT-6.2 Sol on Codex CLI 0.172.0. It imports no ordinary guest history or allowlisted tools. The in-memory guest-query registry retains admissions for its existing 15-minute lifetime, with a six-per-minute limit per sender and a two-minute queue deadline.

Reproduce the installed Codex wire check from `plugin/` with
`bun run scripts/verify-guest-wire.ts`. It sends synthetic turns to a loopback
fixture. The positive control exposes a synthetic model instruction file when
no base instruction is supplied, and the protected profile excludes it and
rejects that configuration before a bridge turn.
