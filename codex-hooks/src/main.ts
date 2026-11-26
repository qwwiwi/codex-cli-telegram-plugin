#!/usr/bin/env bun
// Entry point Codex runs for every hook event: `bun codex-hooks/src/main.ts <Event>`.
// Reads the hook input JSON on stdin, prints the output JSON on stdout, always exits 0.
// The process runner lives only here, so the tests (which drive entry.ts) never spawn programs.
import { homedir } from 'node:os'
import { runHook } from './entry.js'
import type { Runner } from './types.js'

const run: Runner = (argv, options) => {
  const result = Bun.spawnSync([...argv], {
    ...(options.cwd ? { cwd: options.cwd } : {}), stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: options.timeoutMs,
  })
  return { code: result.exitCode, stdout: result.stdout.toString() }
}

console.log(await runHook(process.argv[2], await Bun.stdin.text(), process.env, process.env.HOME ?? homedir(), run))
