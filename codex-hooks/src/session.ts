// SessionStart hooks: 1 gbrain inbox + tasks + heartbeat, 13 session config sanity.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { redactSecrets } from '../../plugin/src/safety/redact.js'
import type { HookContext, HookResult } from './types.js'

const clip = (value: string) => redactSecrets(value.trim()).slice(0, 1500)

export async function gbrainInboxHook(ctx: HookContext): Promise<HookResult> {
  if (!ctx.gbrain) throw new Error('gbrain-inbox: gbrain is not configured')
  const { inbox, tasks, heartbeat } = ctx.config.gbrain.tools
  const parts: string[] = []
  for (const [label, spec] of [['Входящие gbrain', inbox], ['Твои задачи', tasks], ['', heartbeat]] as const) {
    try {
      const answer = clip(await ctx.gbrain.call(spec.name, spec.arguments))
      if (label && answer) parts.push(`${label}:\n${answer}`)
    } catch (error) {
      ctx.log(`gbrain-inbox: ${spec.name} failed: ${(error as Error).message}`)
    }
  }
  return parts.length ? { context: parts.join('\n\n') } : {}
}

// Top-level keys of a TOML file: the lines before the first [table].
function topLevel(toml: string): string {
  const table = toml.search(/^\s*\[/m)
  return table < 0 ? toml : toml.slice(0, table)
}

export async function sessionSanityHook(ctx: HookContext): Promise<HookResult> {
  const problems: string[] = []
  let toml = ''
  try { toml = readFileSync(join(ctx.codexHome, 'config.toml'), 'utf8') } catch { problems.push('нет config.toml в CODEX_HOME') }
  const top = topLevel(toml)
  if (!/^\s*model\s*=\s*"[^"]+"/m.test(top)) problems.push('в config.toml не задан model')
  const approval = /^\s*approval_policy\s*=\s*"([^"]*)"/m.exec(top)?.[1]
  if (approval !== undefined && approval !== 'never') problems.push(`approval_policy = "${approval}", а агент должен работать с approval never`)
  if (!/^\s*multi_agent(?:_v2)?\s*=\s*true/m.test(toml)) problems.push('субагенты выключены: нет multi_agent_v2 = true в [features]')
  try {
    if (!ctx.gbrain) throw new Error('not configured')
    await ctx.gbrain.ping()
  } catch {
    problems.push('gbrain MCP недоступен')
  }
  if (!existsSync(join(ctx.codexHome, 'AGENTS.md'))) problems.push('нет ~/.codex/AGENTS.md')
  if (!problems.length) return {}
  return { context: `Проверка сессии нашла проблемы:\n${problems.map(problem => `- ${problem}`).join('\n')}\nЗапусти /doctor (bun run doctor в plugin/) и сообщи владельцу, что не так.` }
}
