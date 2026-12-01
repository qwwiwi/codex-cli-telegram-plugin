// Recovery of work that was in flight when the bridge stopped: an uncertain
// follow-up, side turns still starting, and side turns Codex accepted.
// A side reservation nothing was sent to Codex for goes back to the queue, so
// a message taken from the queue survives the restart.
//
// Rules: a notice never quotes a synthetic (non-positive) message id, so it is
// sent as plain text; a notice Telegram refuses is logged and never blocks
// clearing the record or draining the queue; the body of a lost agent message
// is kept in the dead-letter store instead of being dropped, and its inbox
// record is removed only once that store accepted it.

import type { Message } from 'grammy/types'

import type { Logger } from '../log.js'
import type { CodexInbox } from './inbox.js'
import { agentBody, agentLabel } from './provenance.js'

// One line of a lost message for the recovery notice (side turns are gone since the single session; this
// recovery settles side records an older release saved).
function taskTitle(text: string | undefined): string {
  const line = (text ?? '').replace(/\s+/gu, ' ').trim()
  return (line.length > 80 ? line.slice(0, 79) + '…' : line) || 'сообщение с вложением'
}

export interface RecoveryNotice {
  text: string
  replyTo?: number
}

export interface RecoveryDeps {
  liveFollowUpId?: number | undefined
  send: (notice: RecoveryNotice) => Promise<void>
  notifyAgent?: boolean
  /** Keeps the body of an agent message whose turn was lost. */
  deadLetter: (record: { agent: string; messageId: number; text: string; stage: 'unconfirmed' | 'interrupted' }) => void
  log: Logger
}

/** Settles follow-ups and side turns that were in flight when the bridge stopped. */
export async function recoverInterruptedWork(inbox: CodexInbox, deps: RecoveryDeps): Promise<void> {
  // Snapshot first: a follow-up held below becomes a side job and waits for the next recovery.
  const jobs = inbox.sideJobs
  const savedFollowUp = inbox.uncertainFollowUp
  const followUp = savedFollowUp?.message_id === deps.liveFollowUpId ? undefined : savedFollowUp
  if (followUp && inbox.followUpNotSent && inbox.provenance(followUp.message_id).origin === 'owner') {
    // Its turn/steer never went out (the bridge stopped while transcribing or preparing it): nothing reached
    // Codex, so it waits in arrival order and runs as a turn of its own. No notice: it is not lost.
    inbox.finishFollowUp(followUp.message_id, true)
  } else if (followUp) {
    if (await settle(inbox, followUp, 'unconfirmed', deps)) inbox.finishFollowUp(followUp.message_id)
    else inbox.holdFollowUp(followUp.message_id)
  }
  for (const job of jobs) {
    const first = job.messages[0]
    if (first && job.unconfirmed && job.notSent) {
      inbox.finishSide(job.id, true)
      if (first.message_id > 0 && inbox.provenance(first.message_id).origin === 'owner') {
        await notify(deps, { text: 'После перезапуска параллельная задача не успела начаться. Сообщение снова в очереди.',
          replyTo: first.message_id })
      }
      continue
    }
    if (!first || await settle(inbox, first, job.unconfirmed ? 'unconfirmed' : 'interrupted', deps, 'side')) {
      inbox.finishSide(job.id)
    }
  }
}

// False when an agent message could not be kept in the dead-letter store:
// its inbox record is then the only copy and must stay.
async function settle(inbox: CodexInbox, message: Message, stage: 'unconfirmed' | 'interrupted',
  deps: RecoveryDeps, kind: 'followUp' | 'side' = 'followUp'): Promise<boolean> {
  const id = message.message_id
  const provenance = inbox.provenance(id)
  let text: string
  let kept = true
  if (provenance.origin === 'agent') {
    try {
      deps.deadLetter({ agent: provenance.agent, messageId: id, text: message.text ?? '', stage })
    } catch {
      kept = false
      deps.log.warn('Could not keep a lost agent message; its record stays for the next recovery')
    }
    if (deps.notifyAgent === false) return kept
    const what = 'Сообщение от агента ' + agentLabel(provenance) + ' («' + taskTitle(agentBody(message.text)) + '»)'
    const where = kept ? ' Текст сохранён в журнале недоставленных.'
      : ' Сохранить текст в журнал недоставленных не удалось, запись оставлена до следующего перезапуска.'
    text = (stage === 'unconfirmed'
      ? what + ': после перезапуска не удалось подтвердить, взял ли его Codex.'
      : what + ': после перезапуска параллельная задача прервалась, результат не получен.') + where
  } else {
    text = stage === 'interrupted'
      ? 'После перезапуска параллельная задача прервалась, результат не получен. Проверь, что уже выполнено, прежде чем запускать её снова.'
      : kind === 'side'
        ? 'После перезапуска не удалось подтвердить, начал ли Codex эту параллельную задачу. Проверь, что уже выполнено, прежде чем запускать её снова.'
        : 'После перезапуска не удалось подтвердить, дошло ли это уточнение до Codex.'
  }
  await notify(deps, { text, ...(id > 0 && provenance.origin === 'owner' ? { replyTo: id } : {}) })
  return kept
}

// A notice Telegram refuses is logged and never blocks clearing the record.
async function notify(deps: RecoveryDeps, notice: RecoveryNotice): Promise<void> {
  try {
    await deps.send(notice)
  } catch {
    deps.log.warn('Could not send a recovery notice; clearing the record anyway')
  }
}
