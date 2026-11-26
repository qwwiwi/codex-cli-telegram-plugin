// Error details the bridge may log: the error's name, its code (Telegram error_code, a Node or RPC code) and a
// redacted, bounded description. Never the request payload or a message body.

import { redactSecrets } from '../safety/redact.js'

const descriptionMax = 300

export interface ErrorDetail {
  name: string
  code?: number | string
  description: string
}

/** What a caught error says about itself, redacted with the bridge's redactor and cut to 300 characters. */
export function errorDetail(error: unknown, secrets: readonly string[] = []): ErrorDetail {
  const fields = typeof error === 'object' && error !== null ? error as Record<string, unknown> : {}
  const name = error instanceof Error ? error.name : typeof error
  const rawCode = fields.error_code ?? fields.code ?? fields.status
  const code = typeof rawCode === 'number' || (typeof rawCode === 'string' && rawCode.length <= 64) ? rawCode : undefined
  const raw = typeof fields.description === 'string' ? fields.description
    : error instanceof Error ? error.message : String(error)
  const description = redactSecrets(raw, secrets).replace(/\s+/gu, ' ').trim().slice(0, descriptionMax)
  return { name, ...(code === undefined ? {} : { code: typeof code === 'string' ? redactSecrets(code, secrets) : code }), description }
}
