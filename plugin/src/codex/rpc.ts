import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'

export type Json = Record<string, unknown>

export const LOCAL_CODEX_COMMAND: readonly [string, ...string[]] = ['codex', 'app-server', '--listen', 'stdio://']

export function object(value: unknown): Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Json
    : {}
}

export interface CodexEvent {
  method: string
  params: Json
}
export interface CodexServerRequest extends CodexEvent {
  id: number | string
}

export type CodexRpcErrorKind = 'rejected' | 'timeout' | 'closed'

/** Why a request failed: Codex answered with an error, nobody answered in time, or the connection is gone. */
export class CodexRpcError extends Error {
  constructor(
    readonly kind: CodexRpcErrorKind,
    message: string,
    readonly code?: number,
    readonly rpcMessage?: string,
  ) {
    super(message)
    this.name = 'CodexRpcError'
  }
}

type Pending = {
  resolve: (value: Json) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

type SoftDeadline = {
  timeoutMs: number
  onTimeout: () => void
  signal: AbortSignal
}

export class CodexRpc {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly pending = new Map<number, Pending>()
  private nextId = 0
  private stopped = false

  constructor(
    cwd: string,
    env: NodeJS.ProcessEnv,
    onEvent: (event: CodexEvent) => void,
    private readonly onClose: () => void,
    command: readonly [string, ...string[]] = LOCAL_CODEX_COMMAND,
    onRequest?: (request: CodexServerRequest) => Promise<Json | undefined>,
  ) {
    const [executable, ...args] = command
    this.child = spawn(executable, args, { cwd, env })
    this.child.stderr.resume()
    this.child.on('error', () => this.close())
    this.child.on('exit', () => this.close())
    this.child.stdin.on('error', () => this.close())
    createInterface({ input: this.child.stdout }).on('line', line => {
      try {
        const message = object(JSON.parse(line))
        if (typeof message.method === 'string') {
          if (typeof message.id === 'number' || typeof message.id === 'string') {
            const request = { id: message.id, method: message.method, params: object(message.params) }
            void Promise.resolve(onRequest?.(request)).catch(() => undefined).then(result => {
              if (this.stopped) return
              this.write(result ? { id: request.id, result } : {
                id: request.id,
                error: { code: -32601, message: 'Interactive request is unsupported' },
              })
            }).catch(() => this.close())
          } else {
            onEvent({ method: message.method, params: object(message.params) })
          }
          return
        }
        if (typeof message.id !== 'number') return
        const request = this.pending.get(message.id)
        if (!request) return
        this.pending.delete(message.id)
        clearTimeout(request.timer)
        if ('error' in message) {
          const failure = object(message.error)
          request.reject(new CodexRpcError(
            'rejected',
            'Codex rejected the request',
            typeof failure.code === 'number' ? failure.code : undefined,
            typeof failure.message === 'string' ? failure.message : undefined,
          ))
        }
        else request.resolve(object(message.result))
      } catch {
        this.close()
      }
    })
  }

  async initialize(timeoutMs?: number): Promise<void> {
    await this.request('initialize', {
      clientInfo: { name: 'krot_telegram', version: '0.6.3' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    }, timeoutMs)
    this.write({ method: 'initialized' })
  }

  /**
   * Sends one request. Without `nonFatalTimeoutMs` an unanswered request closes the connection after
   * `fatalTimeoutMs`: it fails with kind `timeout`, every other pending request with kind `closed`.
   * A soft deadline notifies the caller while keeping the request pending until a response, abort, or close.
   */
  request(method: string, params: Json, nonFatalTimeoutMs?: number | SoftDeadline, fatalTimeoutMs = 30_000): Promise<Json> {
    const deadline = typeof nonFatalTimeoutMs === 'object' ? nonFatalTimeoutMs : undefined
    if (this.stopped || deadline?.signal.aborted) {
      return Promise.reject(new CodexRpcError('closed', 'Codex RPC is closed'))
    }
    const id = this.nextId++
    let abort: (() => void) | undefined
    const response = new Promise<Json>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (deadline) {
          deadline.onTimeout()
          return
        }
        this.pending.delete(id)
        reject(new CodexRpcError('timeout', 'Codex did not answer the request'))
        if (nonFatalTimeoutMs === undefined) this.close()
      }, typeof nonFatalTimeoutMs === 'number' ? nonFatalTimeoutMs : deadline?.timeoutMs ?? fatalTimeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      if (deadline) {
        abort = () => {
          this.pending.delete(id)
          clearTimeout(timer)
          reject(new CodexRpcError('closed', 'Codex RPC was cancelled'))
        }
        deadline.signal.addEventListener('abort', abort, { once: true })
      }
      this.write({ id, method, params })
    })
    return deadline ? response.finally(() => {
      if (abort) deadline.signal.removeEventListener('abort', abort)
    }) : response
  }

  close(): void {
    if (this.stopped) return
    this.stopped = true
    this.child.kill()
    for (const request of this.pending.values()) {
      clearTimeout(request.timer)
      request.reject(new CodexRpcError('closed', 'Connection to Codex App Server closed'))
    }
    this.pending.clear()
    this.onClose()
  }

  private write(message: Json): void {
    this.child.stdin.write(JSON.stringify(message) + '\n')
  }
}
