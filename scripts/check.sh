#!/bin/sh
set -eu

cd "$(dirname "$0")/.."

(
  cd plugin
  printf '%s\n' 'Install locked plugin dependencies'
  bun install --frozen-lockfile --ignore-scripts
  printf '%s\n' 'Run Bun tests'
  bun --no-env-file test
  printf '%s\n' 'Check TypeScript'
  bun --no-env-file node_modules/typescript/bin/tsc --noEmit
  printf '%s\n' 'Build the Telegram bridge'
  bun --no-env-file build src/codex/server.ts --target=bun > /dev/null
)

printf '%s\n' 'Run Python tests'
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s tests
printf '%s\n' 'Build the Codex hooks'
bun --no-env-file build codex-hooks/src/main.ts --target=bun > /dev/null
