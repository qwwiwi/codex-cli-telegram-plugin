// Runs the enabled hooks of one event and renders their results as the Codex hook output JSON.
// Output shapes follow the schemas embedded in Codex CLI 0.172.0 (see codex-hooks/README.md):
// PreToolUse deny = hookSpecificOutput.permissionDecision "deny" + permissionDecisionReason;
// context = hookSpecificOutput.additionalContext; Stop continuation = decision "block" + reason.
import { GBRAIN_HOOKS, type HookId } from './config.js'
import { briefsAtFirstPrompt, briefsAtStart } from './briefs.js'
import { activityLogHook, appendActivity, recordTurn, secretWarningHook } from './post.js'
import { gitGateHook, mainBranchEditHook, repoBaselineHook, safetyHook } from './pre.js'
import { correctionHook, recallHook, subagentNudgeHook } from './prompt.js'
import { gbrainInboxHook, sessionSanityHook } from './session.js'
import { readTurn, updateTurn } from './state.js'
import { dirtyRepoHook, doneEvidenceHook, hangingPrsHook, turnSummaryHook } from './stop.js'
import type { HookContext, HookEvent, HookResult, Json } from './types.js'

type Hook = (ctx: HookContext) => HookResult | Promise<HookResult>
// `id` undefined: internal bookkeeping that always runs. `closed`: an exception denies the call.
interface Step { id: HookId | undefined; hook: Hook; closed?: boolean }

const PLAN: Record<HookEvent, Step[]> = {
  SessionStart: [
    { id: 'session-sanity', hook: sessionSanityHook },
    { id: 'gbrain-inbox', hook: gbrainInboxHook },
    { id: 'active-briefs', hook: briefsAtStart },
  ],
  UserPromptSubmit: [
    { id: 'active-briefs', hook: briefsAtFirstPrompt },
    { id: 'correction', hook: correctionHook },
    { id: 'recall', hook: recallHook },
    { id: 'subagent-nudge', hook: subagentNudgeHook },
  ],
  PreToolUse: [
    { id: 'safety', hook: safetyHook, closed: true },
    { id: 'git-gate', hook: gitGateHook, closed: true },
    { id: 'main-branch-edit', hook: mainBranchEditHook },
    { id: 'dirty-repo', hook: repoBaselineHook },
  ],
  PostToolUse: [
    { id: undefined, hook: recordTurn },
    { id: 'secret-warning', hook: secretWarningHook },
    { id: 'activity-log', hook: activityLogHook },
  ],
  Stop: [
    { id: 'hanging-prs', hook: hangingPrsHook },
    { id: 'done-evidence', hook: doneEvidenceHook },
    { id: 'dirty-repo', hook: dirtyRepoHook },
  ],
}

// Contexts that already logged the gbrain skip: one line per hook process, not one per hook.
const gbrainSkipLogged = new WeakSet<HookContext>()

async function runSteps(ctx: HookContext, steps: Step[]): Promise<HookResult[]> {
  const results: HookResult[] = []
  for (const step of steps) {
    if (step.id && !ctx.config.enabled[step.id]) continue
    if (step.id && GBRAIN_HOOKS.includes(step.id) && !ctx.gbrain) {
      if (!gbrainSkipLogged.has(ctx)) ctx.log(`gbrain hooks skipped: ${ctx.gbrainOff ?? 'gbrain is not configured'}`)
      gbrainSkipLogged.add(ctx)
      continue
    }
    try {
      results.push(await step.hook(ctx))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      ctx.log(`${step.id ?? 'record'}: ${message}`)
      if (step.closed) {
        results.push({ deny: `Заблокировано: проверка безопасности (${step.id}) не сработала, поэтому действие остановлено. Повтори команду проще или спроси владельца.` })
      }
    }
  }
  return results
}

function join(results: HookResult[], key: keyof HookResult): string | undefined {
  const parts = results.map(result => result[key]).filter((part): part is string => Boolean(part))
  return parts.length ? parts.join('\n\n') : undefined
}

export async function dispatch(ctx: HookContext): Promise<Json> {
  const event = ctx.event
  if (event === 'Stop') {
    const turn = readTurn(ctx)
    const quiet = ctx.input.stop_hook_active === true || turn.stopReturned
    const reason = quiet ? undefined : join(await runSteps(ctx, PLAN.Stop), 'block')
    if (reason) {
      updateTurn(ctx, current => { current.stopReturned = true })
      return { decision: 'block', reason }
    }
    await runSteps(ctx, [{ id: 'turn-summary', hook: turnSummaryHook }])
    return {}
  }
  const results = await runSteps(ctx, PLAN[event])
  const deny = event === 'PreToolUse' ? join(results, 'deny') : undefined
  if (deny && ctx.config.enabled['activity-log']) {
    try { appendActivity(ctx, 'denied') } catch (error) { ctx.log(`activity-log: ${error instanceof Error ? error.message : String(error)}`) }
  }
  const context = join(results, 'context')
  if (!deny && !context) return {}
  return {
    hookSpecificOutput: {
      hookEventName: event,
      ...(deny ? { permissionDecision: 'deny', permissionDecisionReason: deny } : {}),
      ...(context ? { additionalContext: context } : {}),
    },
  }
}
