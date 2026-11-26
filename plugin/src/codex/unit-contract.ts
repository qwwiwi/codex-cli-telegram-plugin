// The restart-loop lines every krotov-telegram.service must carry (docs/design/self-update-spec.md, S2).
// install.sh writes them; doctor reports a unit that lacks any of them.
// 6 starts in 300 s: a hard crash at 10 s spacing trips in about a minute, after safe mode (3 boots) acts.
export const UNIT_RESTART_LINES: readonly string[] = [
  'StartLimitIntervalSec=300',
  'StartLimitBurst=6',
  'OnFailure=krotov-telegram-failed.service',
  'Restart=on-failure',
  'RestartSec=10s',
  'RestartForceExitStatus=75',
  'SuccessExitStatus=75',
  'RestartPreventExitStatus=78',
  'TimeoutStopSec=90',
]

/** The contract lines missing from a unit file's text, in contract order. */
export function unitDrift(text: string): string[] {
  const lines = new Set(text.split('\n').map(line => line.trim()))
  return UNIT_RESTART_LINES.filter(line => !lines.has(line))
}
