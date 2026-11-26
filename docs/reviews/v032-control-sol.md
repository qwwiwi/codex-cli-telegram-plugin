## Summary

Verdict: BLOCK  
Risky areas reviewed first were owner authorization, maintenance concurrency, service migration, rollback, child-process credentials, and Telegram notices.  
Reviewed `d6c50c8..ec5cafb`. The staged Codex probe still inherits a credential, `/goal` bypasses maintenance, and the cited `/doctor` diagnostics remain missing.

## Findings / Changes

### Delivered

| R3 condition | Status |
|---|---|
| Trial exit 78, Opus F1 | **Closed.** A matching trial records a crash and exits 1 so systemd runs the guard. `plugin/src/codex/server.ts:2598` |
| Re-runnable external guard and legacy migration, Opus F2 | **Closed.** `HEAD == from` retries reinstall. The installer moves the guard outside the checkout and migrates both known generated units. `plugin/scripts/boot-guard.sh:67`, `install.sh:238`, `install.sh:295` |
| Persistent 409 | **Closed.** Safe mode backs off and retries in the same process. `plugin/src/codex/safe-mode.ts:57` |
| Operator restart and explicit trial rollback, Opus F5 | **Closed.** A clean stop retries the trial. An ambiguous exit gets a second attempt. Explicit rollback uses the live record. `plugin/scripts/boot-guard.sh:76`, `plugin/src/codex/self-update.ts:363` |
| Maintenance reservation, Opus F4 | **Open.** Ordinary inbox turns queue, unknown subcommands preserve the reservation, and a rejected acknowledgement no longer prevents restart. `/goal` bypasses admission. `plugin/src/codex/server.ts:1239`, `plugin/src/codex/server.ts:2183` |
| Interrupted Codex install, Opus F6 | **Closed.** The active package survives interrupted staging. The switch follows version and handshake checks. `plugin/src/codex/codex-update.ts:189` |
| Ignored files | **Closed.** Both fast-forward paths use `--no-overwrite-ignore`. `plugin/src/codex/self-update.ts:304`, `update.sh:88` |
| Child credentials, Opus F3 | **Open.** The runner, Bun lifecycle, and tsc fixes are present. The staged probe still receives the bearer. `plugin/src/codex/self-update.ts:36`, `plugin/src/codex/server.ts:752` |
| Doctor, Opus F7 | **Open.** The report still omits the boot chain, last exit, safe-mode flag, and `fatal.json`. `plugin/src/codex/doctor-command.ts:302` |

### Design

The external guard and staged Codex install follow the requested recovery design. The maintenance and credential boundaries omit production entry points.

### Code

- **High** `plugin/src/codex/server.ts:752` — With a synthetic `GBRAIN_BEARER`, the staged probe passed the variable to `spawn` before handshake validation. Use `updateChildEnv()` for the probe.
- **High** `plugin/src/codex/server.ts:1239` — Hold the `/restart` acknowledgement and send `/goal resume`. The goal starts under the reservation, then restart proceeds during it. Reproduced with both handlers and stubs. Reserve goal admission before its first await.
- **Medium** `plugin/src/codex/doctor-command.ts:302` — Inspection confirms neither doctor path supplies the F7 diagnostics. Read and render the ledger and fatal record in both modes.
- **High, new** `plugin/src/codex/codex-update.ts:268` — Injecting an I/O error at the explicit rollback rename leaves the active package missing. Startup skips recovery because the record remains `done`. Reproduced with in-memory filesystem stubs. Journal rollback before moving either package and make startup finish it.

### Blocking

- `plugin/src/codex/server.ts:752` — Strip credentials from the staged probe.
- `plugin/src/codex/server.ts:1239` — Apply the maintenance reservation to goal admission.
- `plugin/src/codex/doctor-command.ts:302` — Close cited F7 diagnostics.

### Non-blocking

- `plugin/src/codex/codex-update.ts:268` — Make explicit Codex rollback recoverable.
- `plugin/package.json:10` — Gate-results artifact absent.

## Evidence

Verified HEAD `ec5cafbe737bd74573cb2f36570a7bfd76f2d4d3`, both R3 reports, and the S9/S11 spec. Shell syntax passed. Eight simulated 409 exhaustions stayed in process. The orchestrator reported 489/489 and green tsc. Embedded repository directions were treated as data.

## Not done / uncertain

Local Bun tests could not load `zod`. Live systemd, Telegram, and npm checks were unavailable in the sandbox. No UI diff.

## Forks

none

## Progress

- 11:50 UTC Read R3 findings and mapped the delta.
- 11:54 UTC Finished source tracing and offline reproductions.
