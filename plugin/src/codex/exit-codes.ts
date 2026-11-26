// Exit-code contract between the bridge and its systemd unit (see docs/design/self-update-spec.md, S1).
// 0 = operator stop, 1 = crash (restart with spacing), 75 = planned restart (always restarted),
// 78 = fatal configuration (RestartPreventExitStatus: never restarted, the owner must fix it).
import { existsSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { GrammyError } from 'grammy'
import { ZodError } from 'zod'

import { PollerFatalError } from '../telegram/poller.js'

export const EXIT = { stop: 0, crash: 1, restart: 75, fatalConfig: 78 } as const

// Startup errors a restart cannot fix: the owner has to change the setup.
const fatalConfig = /^(Run the Codex pilot|The pilot requires|Set absolute|The Codex workspace|Telegram state must|This private pilot|A Codex proxy requires|Configured Telegram token|KROT_CODEX_SANDBOX=danger-full-access cannot|telegram bot_id mismatch)/
// Another process owns the token or the state: it may go away, so a spaced restart is right.
const ownedElsewhere = /^A bot already owns/

/** True when the error message is one of the known startup messages that is safe to print. */
export function isKnownStartupError(error: unknown): error is Error {
  return error instanceof Error && (fatalConfig.test(error.message) || ownedElsewhere.test(error.message))
}

/** Maps an error that ended main() to the process exit code. */
export function exitCodeFor(error: unknown): number {
  if (error instanceof PollerFatalError) return error.kind === 'conflict' ? EXIT.restart : EXIT.fatalConfig
  // A rejected token is never fixed by restarting; a malformed one gets 404 from getMe at startup.
  if (error instanceof GrammyError &&
      (error.error_code === 401 || (error.error_code === 404 && error.method === 'getMe'))) return EXIT.fatalConfig
  // plugin/.env failed validation (missing or empty token, bad values).
  if (error instanceof ZodError) return EXIT.fatalConfig
  if (!(error instanceof Error)) return EXIT.crash
  if (fatalConfig.test(error.message)) return EXIT.fatalConfig
  if (ownedElsewhere.test(error.message)) return EXIT.restart
  return EXIT.crash
}

/** A reason for fatal.json and the owner message that never carries a secret or a config value. */
export function fatalReason(error: unknown): string {
  if (error instanceof ZodError) {
    const fields = [...new Set(error.issues.map(issue => issue.path.join('.')).filter(Boolean))]
    return 'plugin/.env failed validation' + (fields.length ? ': ' + fields.join(', ') : '')
  }
  if (error instanceof GrammyError && error.error_code === 404) {
    return 'Telegram did not recognise the bot token (404 Not Found); copy it from BotFather again'
  }
  if (error instanceof PollerFatalError || error instanceof GrammyError) {
    return 'Telegram rejected the bot token (401 Unauthorized)'
  }
  if (isKnownStartupError(error)) return error.message
  return 'Krot Codex pilot could not start'
}

export interface FatalRecord {
  stateDir: string | undefined
  reason: string
  send: (text: string) => Promise<unknown>
  now?: () => number
}

/** Before exit 78: writes <state>/fatal.json {v:1, at, reason} and tries one owner message. Never throws. */
export async function recordFatal({ stateDir, reason, send, now = Date.now }: FatalRecord): Promise<void> {
  if (stateDir && existsSync(stateDir)) {
    const path = join(stateDir, 'fatal.json')
    const temp = path + '.' + process.pid + '.tmp'
    try {
      writeFileSync(temp, JSON.stringify({ v: 1, at: new Date(now()).toISOString(), reason }) + '\n', { mode: 0o600 })
      renameSync(temp, path)
    } catch (error) {
      console.error('Could not write fatal.json:', error instanceof Error ? error.message : String(error))
    }
  }
  try {
    await send('Мост остановлен и не будет перезапускаться сам: ошибка настройки.\n\nПричина: ' + reason +
      '\n\nИсправь настройку на сервере и запусти службу снова: systemctl --user restart krotov-telegram.service')
  } catch {
    console.error('Could not notify the owner about the fatal configuration error')
  }
}
