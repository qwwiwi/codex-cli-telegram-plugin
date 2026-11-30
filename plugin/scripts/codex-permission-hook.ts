import { readFileSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { assessPolicy, policyHookOutput } from '../src/codex/legacy-policy.js'
import { object } from '../src/codex/rpc.js'
import { askThreadRole } from '../src/codex/thread-role.js'
import { untrustedToolAllowed } from '../src/codex/untrusted-tools.js'

// Check the bridge before the YAML policy. Forward discussions have no tools.
// With a bridge configured (port and token), the YAML policy applies only to a thread the
// bridge vouches for (allow: true); no answer means deny, so a guest forward thread never
// falls back to the owner's policy. --thread-role also denies when no bridge is configured.
// A YAML-only command (no port, no token file) never asks the bridge, so the bridge's startup
// hook proof fails and it does not open forward discussions as Codex threads.
const publicDenied = 'Инструменты недоступны в этом чате.'
const agentDenied = 'Этот ход отвечает на чужой текст (пересланный пост, сообщение агента): можно только читать и искать файлы.'
const bridgeDenied ='Инструменты заблокированы: мост не подтвердил этот чат (мост недоступен или остановлен).'

function readToken(tokenFile: string | undefined): string | undefined {
  if (!tokenFile || !isAbsolute(tokenFile)) return
  const token = readFileSync(tokenFile, 'utf8').trim()
  return /^[a-z0-9_-]{32,128}$/i.test(token) ? token : undefined
}

async function main(): Promise<ReturnType<typeof policyHookOutput>> {
  try {
    const argv = process.argv.slice(2)
    const roleCheck = argv.includes('--thread-role')
    const [policyFile, portText, tokenFile, scope] = argv.filter(arg => arg !== '--thread-role')
    if (!policyFile || !isAbsolute(policyFile) || statSync(policyFile).size > 64 * 1024) return policyHookOutput(false)
    const input = object(JSON.parse(await Bun.stdin.text()))
    const port = Number(portText)
    const validPort = Number.isInteger(port) && port >= 1 && port <= 65535
    const token = validPort ? readToken(tokenFile) : undefined
    const role = token ? await askThreadRole(port, token, input.session_id) : undefined
    if (role?.role === 'guest' || role?.role === 'public') return policyHookOutput(false, publicDenied)
    // A port or token file given but unusable is a bridge configured wrong, not "no bridge".
    const bridgeConfigured = Boolean(portText || tokenFile)
    if ((bridgeConfigured || roleCheck) && role?.allow !== true) return policyHookOutput(false, bridgeDenied)
    // An untrusted turn (forward, agent webhook, subagent wake) only reads: MCP servers and other tools run
    // outside its read-only sandbox. A read it may make still goes through the YAML rules below.
    if (role?.role === 'agent' && !untrustedToolAllowed(input.tool_name, input.tool_input)) {
      return policyHookOutput(false, agentDenied)
    }
    const verdict = assessPolicy(readFileSync(policyFile, 'utf8'), input, scope,
      process.env.KROT_CODEX_APPROVAL_MODE === 'risky')
    if (verdict.tier !== 'confirm') return policyHookOutput(verdict.tier === 'allow', verdict.reason)
    if (!token) return policyHookOutput(false)
    const { command } = object(input.tool_input)
    const target = typeof command === 'string' ? command : JSON.stringify(input.tool_input)
    const { session_id: threadId, turn_id: turnId, tool_use_id: itemId } = input
    const operation = typeof threadId === 'string' && typeof turnId === 'string' && typeof itemId === 'string'
      ? { threadId, turnId, itemId } : undefined
    const endpoint = 'http://127.0.0.1:' + port + '/hooks/permission/request'
    const result = await fetch(endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(125_000),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: input.tool_name === 'apply_patch' ? 'file' : 'command',
        target, cwd: input.cwd, reason: verdict.reason, sessionId: threadId, operation }),
    })
    return policyHookOutput(result.ok && object(await result.json()).decision === 'accept')
  } catch {
    return policyHookOutput(false, 'Профиль разрешений не смог проверить действие.')
  }
}

console.log(JSON.stringify(await main()))
