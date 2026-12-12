import { execFileSync } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { ETC_CODEX } from '../../../codex-hooks/src/install.js'
import { instructionsSelfEdit, MANAGED_DIR_ENV, rootOnly, SELF_EDIT_FILE, SELF_MANAGED_FILE, selfManaged, type OwnerTrust } from '../../../codex-hooks/src/scope.js'

export const OWNER_INSTRUCTIONS_CHECK_PREFIX = 'Защита инструкций Codex: '
const instructionFiles = ['AGENTS.md', 'AGENTS.override.md']

export function ownerInstructionsHome(env: NodeJS.ProcessEnv, cwd = process.cwd()): string {
  return resolve(cwd, env.CODEX_HOME || join(env.HOME ?? homedir(), '.codex'))
}

// Whether an owner's root-set switch next to the managed hooks lists `uid` (instructions-self-edit,
// or self-managed, which includes it): that user's agent may edit its own instruction files, so a
// missing chattr flag on them is the owner's decision. The same reader as the PreToolUse guard: a
// missing, malformed or untrusted switch means locked.
export function instructionsSelfEditOn(etc = ETC_CODEX, uid: number | undefined = process.getuid?.(),
  trust: OwnerTrust = rootOnly): boolean {
  return instructionsSelfEdit({ [MANAGED_DIR_ENV]: join(etc, 'hooks') }, uid, trust)
}

// The switch that lists this user: the self-managed one when it does, else instructions-self-edit.
const switchName = () => selfManaged({ [MANAGED_DIR_ENV]: join(ETC_CODEX, 'hooks') }) ? SELF_MANAGED_FILE : SELF_EDIT_FILE

function readAttributes(path: string): string {
  return execFileSync('lsattr', ['-d', '--', path], {
    encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
    stdio: ['ignore', 'pipe', 'ignore'], timeout: 2_000,
  })
}

function fileProtection(path: string, read: typeof readAttributes): 'protected' | 'mutable' | 'missing' | 'invalid' | 'unverified' {
  try {
    if (!lstatSync(path).isFile()) return 'invalid'
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unverified'
  }
  try {
    // lsattr prints the flags first. The path itself can contain the letter i.
    const flags = /^([-A-Za-z]{10,})[ \t]/.exec(read(path))?.[1]
    if (flags) return flags.includes('i') ? 'protected' : 'mutable'
  } catch {
    // lsattr may be missing, or the filesystem may not support the probe.
  }
  return 'unverified'
}

function ownerCommand(path: string): string {
  const arg = /^[\w./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`
  return `sudo chattr +i ${arg}`
}

const reasons = {
  mutable: '',
  missing: ' (файл отсутствует)',
  invalid: ' (путь должен указывать на обычный файл)',
  unverified: ' (не удалось проверить атрибут через lsattr)',
}

function checkFiles(codexHome: string, read: typeof readAttributes, startup: boolean, selfEdit: boolean) {
  const checks: { status: 'ok' | 'warning' | 'error'; message: string }[] = []
  for (const name of instructionFiles) {
    const path = join(codexHome, name)
    const protection = fileProtection(path, read)
    if (protection === 'missing' && (startup || name === 'AGENTS.override.md')) continue
    // Switched on by the owner: a writable file is what was asked for, not a missing lock. Each
    // state is reported as what it is, and none of them asks for chattr +i.
    if (selfEdit && protection !== 'protected') {
      const label = OWNER_INSTRUCTIONS_CHECK_PREFIX + path
      const by = `(переключатель ${join(ETC_CODEX, 'hooks', switchName())})`
      checks.push(protection === 'invalid'
        // The guard does not open a symlink to a listed user either (codex-hooks safety.ts).
        ? { status: 'warning', message: `${label}: путь должен указывать на обычный файл. Пока это ссылка или не файл, агент править его не может, ` +
          `хотя владелец это разрешил ${by}` }
        : { status: 'ok', message: `${label}: ${{
          mutable: 'агент правит этот файл сам – так решил владелец',
          missing: 'файл отсутствует; владелец разрешил агенту создать и править его',
          unverified: 'владелец разрешил агенту править этот файл; не удалось проверить атрибут через lsattr, поэтому неизвестно, открыт ли файл для записи',
        }[protection]} ${by}` })
      continue
    }
    if (name === 'AGENTS.override.md' && protection === 'mutable') {
      checks.push({
        status: 'error',
        message: `${OWNER_INSTRUCTIONS_CHECK_PREFIX}AGENTS.override.md exists and is not owner-locked – Codex reads it instead of AGENTS.md. ` +
          `Команда для владельца: ${ownerCommand(path)}`,
      })
      continue
    }
    const label = OWNER_INSTRUCTIONS_CHECK_PREFIX + path
    checks.push(protection === 'protected'
      ? { status: 'ok', message: `${label}: protected` }
      : { status: 'warning', message: `${label}: NOT protected${reasons[protection]}. Команда для владельца: ${ownerCommand(path)}` })
  }
  return checks
}

export function ownerInstructionChecks(codexHome: string, read = readAttributes, selfEdit = instructionsSelfEditOn()) {
  return checkFiles(codexHome, read, false, selfEdit)
}

export async function reportOwnerInstructionsAtStartup(codexHome: string, warn: (text: string) => void,
  sendOwner: (text: string) => Promise<unknown>, read = readAttributes, selfEdit = instructionsSelfEditOn()): Promise<void> {
  const messages = checkFiles(codexHome, read, true, selfEdit).filter(check => check.status !== 'ok').map(check => check.message)
  if (messages.length === 0) return
  warn(messages.join(' | '))
  await sendOwner(messages.join('\n'))
}
