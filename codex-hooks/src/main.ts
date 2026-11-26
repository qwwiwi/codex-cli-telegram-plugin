#!/usr/bin/env bun
// Entry point Codex runs for every hook event: `bun codex-hooks/src/main.ts <Event>`.
// Reads the hook input JSON on stdin and prints the output JSON on stdout. Fails closed: any crash
// of a PreToolUse run prints a deny and exits 2; every other event fails open (exit 0).
// The process runner lives only here, so the tests (which drive entry.ts) never spawn programs.
import { homedir } from 'node:os'
import { runMain } from './entry.js'
import type { Runner } from './types.js'

const run: Runner = (argv, options) => {
  const result = Bun.spawnSync([...argv], {
    ...(options.cwd ? { cwd: options.cwd } : {}), stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: options.timeoutMs,
  })
  return { code: result.exitCode, stdout: result.stdout.toString() }
}

const event = process.argv[2]
try {
  const result = await runMain(event, await Bun.stdin.text(), process.env, process.env.HOME ?? homedir(), run)
  console.log(result.stdout)
  process.exitCode = result.code
} catch {
  // Reading stdin itself failed.
  if (event === 'PreToolUse') {
    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
      permissionDecisionReason: 'Заблокировано: хук не смог прочитать вызов инструмента.' } }))
    process.exitCode = 2
  } else console.log('{}')
}
