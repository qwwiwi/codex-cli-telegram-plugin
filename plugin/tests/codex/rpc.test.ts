import { expect, test } from 'bun:test'
import { CodexRpc, CodexRpcError } from '../../src/codex/rpc.js'

const answering = [process.execPath, '-e', `
  import { createInterface } from 'node:readline';
  createInterface({ input: process.stdin }).on('line', line => {
    const request = JSON.parse(line);
    if (request.method === 'refuse') console.log(JSON.stringify({ id: request.id, error: { code: -32600, message: 'no active turn to steer' } }));
    if (request.method === 'ping') console.log(JSON.stringify({ id: request.id, result: { ok: true } }));
  });
`] as const

async function failure(promise: Promise<unknown>): Promise<CodexRpcError> {
  const error = await promise.then(() => undefined, (e: unknown) => e)
  expect(error).toBeInstanceOf(CodexRpcError)
  return error as CodexRpcError
}

test('C1 a rejected request carries kind rejected with the JSON-RPC code and message', async () => {
  const rpc = new CodexRpc(process.cwd(), process.env, () => {}, () => {}, answering)
  try {
    const error = await failure(rpc.request('refuse', {}))
    expect(error.kind).toBe('rejected')
    expect(error.code).toBe(-32600)
    expect(error.rpcMessage).toBe('no active turn to steer')
    expect(await rpc.request('ping', {})).toEqual({ ok: true })
  } finally { rpc.close() }
})

test('C1 a non-fatal timeout is kind timeout; a fatal one is kind timeout and closes the rest as closed', async () => {
  let closed = 0
  const rpc = new CodexRpc(process.cwd(), process.env, () => {}, () => { closed += 1 }, answering)
  expect((await failure(rpc.request('silent', {}, 20))).kind).toBe('timeout')
  expect(closed).toBe(0)
  const fatal = failure(rpc.request('silent', {}, undefined, 20))
  const other = failure(rpc.request('silent', {}))
  expect((await fatal).kind).toBe('timeout')
  expect((await other).kind).toBe('closed')
  expect(closed).toBe(1)
})

test('C1 a request on a closed connection is kind closed', async () => {
  const rpc = new CodexRpc(process.cwd(), process.env, () => {}, () => {}, answering)
  rpc.close()
  expect((await failure(rpc.request('ping', {}))).kind).toBe('closed')
})

test('a timed-out worker probe keeps the connection usable', async () => {
  let closed = false
  const rpc = new CodexRpc(process.cwd(), process.env, () => {}, () => { closed = true }, [process.execPath, '-e', `
    import { createInterface } from 'node:readline';
    createInterface({ input: process.stdin }).on('line', line => {
      const request = JSON.parse(line);
      if (request.method === 'ping') console.log(JSON.stringify({ id: request.id, result: { ok: true } }));
    });
  `])
  try {
    await expect(rpc.request('thread/read', {}, 20)).rejects.toThrow('did not answer')
    expect(await rpc.request('ping', {})).toEqual({ ok: true })
    expect(closed).toBe(false)
  } finally { rpc.close() }
})
