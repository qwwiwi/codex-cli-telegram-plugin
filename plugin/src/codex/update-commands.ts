// Owner commands /restart and /update [check | rollback | codex [check]] (docs/design/self-update-spec.md, S6 and S9).
// Every answer goes to the owner before the restart; the restart itself is the caller's: it
// records the intent (restart-intent.ts) and exits 75, so systemd starts the bridge again.
import type { CodexCheck, CodexApply } from './codex-update.js'
import type { RestartAdmission, RestartIntent } from './restart-intent.js'
import { refusedRestartText } from './restart-intent.js'
import type { ApplyResult, RollbackResult, UpdateCheck } from './self-update.js'

export interface UpdateCommandDeps {
  send: (text: string) => Promise<unknown>
  /** True while a task, a goal or a queue is running: an update waits for it. */
  busy: () => boolean
  /** Records the intent and, when admitted, ends the process with exit 75. */
  restart: (kind: RestartIntent['kind'], ownerMessageId: number | undefined, toCommit?: string) => RestartAdmission
  selfUpdate: {
    check(): Promise<UpdateCheck>
    apply(plan: Extract<UpdateCheck, { kind: 'plan' }>): Promise<ApplyResult>
    rollback(): Promise<RollbackResult>
  }
  /** Undefined behind the root relay: there Codex belongs to the server, not to this bridge. */
  codexUpdate: {
    check(): Promise<CodexCheck>
    apply(check: Extract<CodexCheck, { kind: 'newer' }>): Promise<CodexApply>
  } | undefined
  /** True while the boot after /update has not reached the health mark: a restart now would roll it back. */
  trialPending?: () => boolean
}

const short = (sha: string) => sha.slice(0, 12)
const busyText = 'Сейчас идёт задача. Дождись её конца или отправь /stop, потом повтори команду.'
const stageText: Record<string, string> = {
  state: 'проверка копии', merge: 'git fast-forward', install: 'установка зависимостей', tsc: 'проверка типов (tsc)',
  version: 'проверка версии', handshake: 'проверка связи с Codex App Server',
}

// «обнови кодекс», «обнови, пожалуйста, Codex», «update codex»: the whole message, nothing else in it.
const codexRequest = /^(?:обнови(?:ть)?|update)(?:[\s,]+(?:пожалуйста|please))?[\s,]+(?:кодекс|codex)(?:[\s,]+(?:пожалуйста|please))?[\s.!]*$/iu

/** The owner asked in plain words to update Codex («обнови кодекс»). */
export function isCodexUpdateRequest(text: string | undefined): boolean {
  return codexRequest.test((text ?? '').trim())
}

export class UpdateCommands {
  // An update, rollback or Codex install is running: a restart now would leave it half done.
  private running = false

  constructor(readonly deps: UpdateCommandDeps) {}

  /** Handles /restart and /update; false for any other command. */
  async handle(name: string, args: string, messageId: number | undefined): Promise<boolean> {
    const words = args.trim().toLowerCase().split(/\s+/).filter(Boolean)
    if (name === 'restart' && this.running) {
      await this.deps.send('Сейчас идёт обновление. Не перезапускаюсь: перезапущусь сам, когда оно закончится.')
      return true
    }
    if (name === 'restart' && this.deps.trialPending?.()) {
      await this.deps.send('Новая версия ещё проверяется после /update (до 3 минут). Перезапуск сейчас откатил бы её. ' +
        'Повтори /restart чуть позже или верни прежнюю версию командой /update rollback.')
      return true
    }
    if (name === 'restart') {
      await this.deps.send('Перезапускаюсь. Вернусь через 10–20 секунд.')
      await this.restart('restart', messageId)
      return true
    }
    if (name !== 'update') return false
    const known = words.length === 0 || ['codex', 'кодекс', 'rollback', 'check'].includes(words[0]!)
    if (known && this.running) {
      await this.deps.send('Обновление уже идёт.')
      return true
    }
    this.running = known
    try {
      if (words[0] === 'codex' || words[0] === 'кодекс') await this.codex(words[1] === 'check', messageId)
      else if (words[0] === 'rollback') await this.rollback(messageId)
      else if (words.length === 0 || words[0] === 'check') await this.update(words[0] === 'check', messageId)
    } finally {
      this.running = false
    }
    if (!known) await this.deps.send('/update — обновить мост\n/update check — только показать обновления\n' +
      '/update rollback — вернуть версию до последнего /update\n/update codex — обновить Codex')
    return true
  }

  private async restart(kind: RestartIntent['kind'], messageId: number | undefined, toCommit?: string): Promise<void> {
    const admitted = this.deps.restart(kind, messageId, toCommit)
    if (!admitted.ok) await this.deps.send(refusedRestartText(admitted.reason))
  }

  private async update(checkOnly: boolean, messageId: number | undefined): Promise<void> {
    if (!checkOnly && this.deps.busy()) {
      await this.deps.send(busyText)
      return
    }
    const plan = await this.deps.selfUpdate.check()
    if (plan.kind === 'refused') {
      await this.deps.send(plan.text)
      return
    }
    if (plan.kind === 'current') {
      await this.deps.send('Мост уже последней версии (' + short(plan.head) + ').')
      return
    }
    const list = plan.commits.map(line => '• ' + line).join('\n') +
      (plan.total > plan.commits.length ? `\n… и ещё ${plan.total - plan.commits.length}` : '')
    const head = `Новых коммитов: ${plan.total} (${short(plan.from)} → ${short(plan.to)}).\n\n${list}`
    if (checkOnly) {
      await this.deps.send(head + '\n\nЧтобы установить, отправь /update.')
      return
    }
    await this.deps.send(head + '\n\nОбновляю. После перезапуска проверю, что новая версия работает; если нет, сам верну прежнюю и напишу.')
    const result = await this.deps.selfUpdate.apply(plan)
    if (!result.ok) {
      await this.deps.send('Не обновился: ' + (stageText[result.stage] ?? result.stage) + '.\n\n' + result.detail + '\n\n' +
        (result.restored ? 'Копия осталась на прежней версии, бот работает как раньше.'
          : '⚠️ Вернуть прежнюю версию автоматически не получилось. Проверь на сервере git status и bun install.'))
      return
    }
    await this.deps.send('Обновление установлено, перезапускаюсь.')
    await this.restart('update', messageId, result.to)
  }

  private async rollback(messageId: number | undefined): Promise<void> {
    if (this.deps.busy()) {
      await this.deps.send(busyText)
      return
    }
    const result = await this.deps.selfUpdate.rollback()
    if (!result.ok) {
      await this.deps.send(result.text)
      return
    }
    await this.deps.send('Вернул версию ' + short(result.to) + ' (была ' + short(result.from) + '). Перезапускаюсь.')
    await this.restart('rollback', messageId, result.to)
  }

  private async codex(checkOnly: boolean, messageId: number | undefined): Promise<void> {
    const codex = this.deps.codexUpdate
    if (!codex) {
      await this.deps.send('Обновление Codex из чата недоступно: этот мост работает с Codex сервера через root relay. Обнови Codex на сервере.')
      return
    }
    if (!checkOnly && this.deps.busy()) {
      await this.deps.send(busyText)
      return
    }
    const check = await codex.check()
    if (check.kind === 'refused') {
      await this.deps.send(check.text)
      return
    }
    if (check.kind === 'current') {
      await this.deps.send('Codex уже последней версии: ' + check.installed + '.')
      return
    }
    const head = `Codex: установлен ${check.installed}, доступен ${check.latest}.\n\nЧто нового:\n${check.changelog}`
    if (checkOnly) {
      await this.deps.send(head + '\n\nЧтобы установить, отправь /update codex.')
      return
    }
    await this.deps.send(head + '\n\nОбновляю Codex.')
    const result = await codex.apply(check)
    if (!result.ok) {
      await this.deps.send('Не обновил Codex: ' + (stageText[result.stage] ?? result.stage) + '. ' + result.detail + '\n\n' +
        (result.restored ? 'Вернул прежнюю версию ' + check.installed + ', всё работает как раньше.'
          : '⚠️ Прежнюю версию ' + check.installed + ' вернуть не удалось. На сервере: npm install -g @openai/codex@' + check.installed))
      return
    }
    await this.deps.send(`Codex обновлён: ${result.from} → ${result.to}.\nМодели: ${result.models.join(', ') || 'список пуст'}\n\n` +
      'Перезапускаюсь, чтобы работать на новом Codex. Новые модели будут в /cc → Модель сразу после перезапуска.')
    await this.restart('codex', messageId)
  }
}
