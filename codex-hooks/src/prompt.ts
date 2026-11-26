// UserPromptSubmit hooks: 2 recall, 3 correction, 12 subagent nudge (11 lives in briefs.ts).
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { redactSecrets } from '../../plugin/src/safety/redact.js'
import { cwdOf } from './repo.js'
import { text, type HookContext, type HookResult } from './types.js'

const prompt = (ctx: HookContext) => text(ctx.input.prompt).trim()

export async function recallHook(ctx: HookContext): Promise<HookResult> {
  const message = prompt(ctx)
  if (message.length < 12 || message.startsWith('/')) return {}
  if (!ctx.gbrain) throw new Error('recall: gbrain is not configured')
  const spec = ctx.config.gbrain.tools.recall
  const answer = await ctx.gbrain.call(spec.server, spec.name, { ...spec.arguments, query: message.slice(0, 500) })
  const facts = answer.split('\n').map(line => line.trim()).filter(Boolean).slice(0, 5)
  if (!facts.length) return {}
  return { context: `Из памяти gbrain по сообщению владельца:\n${facts.map(fact => `- ${redactSecrets(fact).slice(0, 300)}`).join('\n')}` }
}

const CORRECTION = /не\s+надо|так\s+не\s+работает|неправильно|я\s+же\s+просил[аи]?/i

export function correctionHook(ctx: HookContext): HookResult {
  const message = prompt(ctx)
  if (!CORRECTION.test(message)) return {}
  const dir = join(cwdOf(ctx), 'learning')
  mkdirSync(dir, { recursive: true })
  const quote = redactSecrets(message).slice(0, 200)
  return { context: `Владелец поправил тебя: «${quote}». Исправь работу и до конца хода запиши урок в learning/ (${dir}): файл learning/<дата>-<тема>.md с тем, что было не так, правилом на будущее и одной строкой «почему».` }
}

const RESEARCH = /параллельн|изучи|сравни|исследуй|ресёрч|ресерч|проанализируй/i

export function subagentNudgeHook(ctx: HookContext): HookResult {
  const message = prompt(ctx)
  const items = message.split('\n').filter(line => /^\s*(?:[-*•]|\d+[.)])\s+/.test(line)).length
  const questions = (message.match(/\?/g) ?? []).length
  if (!RESEARCH.test(message) && items < 3 && questions < 3) return {}
  return { context: 'Это задача из нескольких частей: раздай независимые части субагентам (multi_agent: spawn_agent, затем wait и close_agent), каждому дай узкую задачу и критерий готовности. В основном контексте держи только план и итоги, результаты субагентов проверь сама.' }
}
