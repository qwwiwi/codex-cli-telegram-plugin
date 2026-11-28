// Run with bun run scripts/verify-guest-wire.ts on Codex CLI 0.172.0.
// Captures real App Server inference requests locally without using account credentials.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { guestRuntimeProblem } from '../src/codex/multiuser-readiness.js'
import {
  GUEST_CATALOG_FILE, GUEST_FEATURES_OFF, GUEST_MODEL, GUEST_MODEL_CATALOG, GUEST_VERIFIED_CODEX_BUILD,
  guestThreadParams, PUBLIC_FEATURES_OFF, publicTurnParams,
} from '../src/codex/public-profile.js'
import { CodexRpc, object } from '../src/codex/rpc.js'

const installed = Bun.spawnSync(['codex', '--version'], { env: { PATH: process.env.PATH } })
assert.equal(installed.stdout.toString().trim(), GUEST_VERIFIED_CODEX_BUILD)

const ancestorMarker = 'guest-wire-test-ancestor-instructions'
const modelFileMarker = 'guest-wire-test-model-instructions'
const projectMarker = 'guest-wire-test-project-instructions'

async function capture(modelFile: boolean, explicitBase: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'krot-guest-wire-'))
  const home = join(root, 'home')
  const repo = join(root, 'repo')
  const cwd = join(repo, 'work')
  const catalog = join(home, GUEST_CATALOG_FILE)
  const instructions = join(root, 'model-instructions.md')
  const request = Promise.withResolvers<Record<string, unknown>>()
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(incoming) {
      if (incoming.method !== 'POST' || new URL(incoming.url).pathname !== '/v1/responses') {
        return new Response(null, { status: 404 })
      }
      request.resolve(object(await incoming.json()))
      return new Response(null, { status: 400 })
    },
  })
  let rpc: CodexRpc | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    for (const path of [home, cwd, join(repo, '.git'), join(repo, '.codex')]) {
      mkdirSync(path, { recursive: true, mode: 0o700 })
    }
    writeFileSync(catalog, GUEST_MODEL_CATALOG, { mode: 0o400 })
    writeFileSync(instructions, modelFileMarker)
    writeFileSync(join(repo, '.codex', 'config.toml'), 'developer_instructions = "' + ancestorMarker + '"\n')
    writeFileSync(join(repo, 'AGENTS.md'), projectMarker)
    writeFileSync(join(home, 'config.toml'), [
      'model = "' + GUEST_MODEL + '"',
      'model_provider = "openai"',
      'model_catalog_json = ' + JSON.stringify(catalog),
      'openai_base_url = "http://127.0.0.1:' + server.port + '/v1"',
      'project_doc_max_bytes = 0',
      'project_root_markers = []',
      'web_search = "disabled"',
      'skills.bundled.enabled = false',
      'tools.experimental_request_user_input.enabled = false',
      ...(modelFile ? ['model_instructions_file = ' + JSON.stringify(instructions)] : []),
      '[projects.' + JSON.stringify(repo) + ']',
      'trust_level = "trusted"',
      '[apps._default]',
      'enabled = false',
      '[features]',
      'hooks = true',
      ...[...PUBLIC_FEATURES_OFF, ...GUEST_FEATURES_OFF].map(name => name + ' = false'),
    ].join('\n'))
    const blocked = 'http://127.0.0.1:1'
    rpc = new CodexRpc(cwd, {
      PATH: process.env.PATH, HOME: root, CODEX_HOME: home, OPENAI_API_KEY: 'synthetic-local-fixture',
      HTTP_PROXY: blocked, HTTPS_PROXY: blocked, ALL_PROXY: blocked, NO_PROXY: '127.0.0.1,localhost',
    }, () => {}, () => {})
    await rpc.initialize(10_000)
    const config = await rpc.request('config/read', { cwd, includeLayers: false }, 10_000)
    const params = guestThreadParams(cwd, 'You are a local wire test.')
    if (!explicitBase) delete params.baseInstructions
    const thread = await rpc.request('thread/start', params, 10_000)
    const problem = guestRuntimeProblem(thread, config, catalog)
    const threadId = object(thread.thread).id
    assert.equal(typeof threadId, 'string')

    // Only synthetic inputs are sent here, including the intentionally unsafe positive control.
    await rpc.request('turn/start', {
      threadId, ...publicTurnParams(cwd), input: [{ type: 'text', text: 'Local fixture', text_elements: [] }],
    }, 10_000)
    const body = await Promise.race([
      request.promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('No local Responses request')), 15_000) }),
    ])
    await rpc.request('thread/unsubscribe', { threadId }, 2000)
    assert.ok(Array.isArray(body.input))
    const input = body.input.map(object)
    assert.equal(body.model, GUEST_MODEL)
    assert.equal(Array.isArray(body.tools) ? body.tools.length : 0, 0)
    assert.equal(input.filter(item => item.type === 'additional_tools').length, 0)
    const serialized = JSON.stringify(body)
    assert.equal(serialized.includes(ancestorMarker), false)
    assert.equal(serialized.includes(projectMarker), false)
    return { problem, modelMarker: serialized.includes(modelFileMarker) }
  } finally {
    clearTimeout(timer)
    rpc?.close()
    server.stop(true)
    rmSync(root, { recursive: true, force: true })
  }
}

assert.deepEqual(await capture(false, true), { problem: undefined, modelMarker: false })
const unsafe = await capture(true, false)
assert.match(unsafe.problem ?? '', /loaded instructions/)
assert.equal(unsafe.modelMarker, true)
assert.deepEqual(await capture(true, true), { problem: unsafe.problem, modelMarker: false })
console.log('Guest wire checks passed: no tools, no ancestor instructions, inherited model file rejected and excluded.')
