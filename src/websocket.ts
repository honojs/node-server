import type { UpgradeWebSocket, WSContext } from 'hono/ws'
import { defineWebSocketHelper } from 'hono/ws'
import type { IncomingMessage } from 'node:http'
import { STATUS_CODES } from 'node:http'
import type { Duplex } from 'node:stream'
import { RequestError } from './error'
import { newHeadersFromIncoming } from './headers'
import type { FetchCallback, ServerType } from './types'
import { buildUrl, validateRequestTarget } from './url'
import type { WebSocketData, WebSocketLike, WebSocketServerLike } from './websocket-types'

interface CloseEventInit extends EventInit {
  code?: number
  reason?: string
  wasClean?: boolean
}

/**
 * @link https://developer.mozilla.org/en-US/docs/Web/API/CloseEvent
 */
export const CloseEvent: typeof globalThis.CloseEvent =
  globalThis.CloseEvent ??
  class extends Event {
    #eventInitDict

    constructor(type: string, eventInitDict: CloseEventInit = {}) {
      super(type, eventInitDict)
      this.#eventInitDict = eventInitDict
    }

    get wasClean(): boolean {
      return this.#eventInitDict.wasClean ?? false
    }

    get code(): number {
      return this.#eventInitDict.code ?? 0
    }

    get reason(): string {
      return this.#eventInitDict.reason ?? ''
    }
  }

interface ErrorEventInit extends EventInit {
  message?: string
  filename?: string
  lineno?: number
  colno?: number
  error?: unknown
}

/**
 * Node.js has no global `ErrorEvent`, unlike `Event`/`MessageEvent`/`CloseEvent`.
 * @link https://developer.mozilla.org/en-US/docs/Web/API/ErrorEvent
 */
export const ErrorEvent: typeof globalThis.ErrorEvent =
  globalThis.ErrorEvent ??
  class extends Event {
    #eventInitDict

    constructor(type: string, eventInitDict: ErrorEventInit = {}) {
      super(type, eventInitDict)
      this.#eventInitDict = eventInitDict
    }

    get message(): string {
      return this.#eventInitDict.message ?? ''
    }

    get filename(): string {
      return this.#eventInitDict.filename ?? ''
    }

    get lineno(): number {
      return this.#eventInitDict.lineno ?? 0
    }

    get colno(): number {
      return this.#eventInitDict.colno ?? 0
    }

    get error(): unknown {
      return this.#eventInitDict.error ?? null
    }
  }

const generateConnectionSymbol = () => Symbol('connection')

type WaitForWebSocket = (
  request: IncomingMessage,
  connectionSymbol: symbol
) => Promise<WebSocketLike>

const CONNECTION_SYMBOL_KEY: unique symbol = Symbol('CONNECTION_SYMBOL_KEY')
const WAIT_FOR_WEBSOCKET_SYMBOL: unique symbol = Symbol('WAIT_FOR_WEBSOCKET_SYMBOL')

export type UpgradeBindings = {
  incoming: IncomingMessage
  outgoing: undefined
  wss: WebSocketServerLike
  [CONNECTION_SYMBOL_KEY]?: symbol
  [WAIT_FOR_WEBSOCKET_SYMBOL]?: WaitForWebSocket
}

type UpgradeWebSocketOptions = {
  onError: (err: unknown) => void
}

// Hop-by-hop headers per RFC 9110 Section 7.6.1
// (https://www.rfc-editor.org/rfc/rfc9110.html#name-connection) plus
// `keep-alive` (commonly treated as hop-by-hop by HTTP implementations) and
// WebSocket handshake headers managed by `ws` itself. These must not be
// forwarded onto the upgrade response or the handshake will be corrupted.
const responseHeadersToSkip = new Set([
  'connection',
  'content-length',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'sec-websocket-accept',
  'sec-websocket-extensions',
  'sec-websocket-protocol',
])

const appendResponseHeaders = (headers: string[], responseHeaders?: Headers) => {
  if (!responseHeaders) {
    return
  }
  responseHeaders.forEach((value, key) => {
    if (responseHeadersToSkip.has(key.toLowerCase())) {
      return
    }
    headers.push(`${key}: ${value}`)
  })
}

const rejectUpgradeRequest = (socket: Duplex, status: number, responseHeaders?: Headers) => {
  if (socket.destroyed) {
    return
  }
  const responseLines = ['Connection: close', 'Content-Length: 0']
  appendResponseHeaders(responseLines, responseHeaders)

  // end() alone only half-closes, and nothing reads the socket after this, so destroy it once
  // the response is written.
  socket.end(
    `HTTP/1.1 ${status.toString()} ${STATUS_CODES[status] ?? ''}\r\n` +
      `${responseLines.join('\r\n')}\r\n` +
      '\r\n',
    () => socket.destroy()
  )
}

const createUpgradeRequest = (request: IncomingMessage, signal: AbortSignal): Request => {
  const protocol = (request.socket as { encrypted?: boolean }).encrypted ? 'https' : 'http'
  const incomingUrl = request.url ?? '/'
  let url: string
  try {
    if (
      incomingUrl[0] !== '/' &&
      (incomingUrl.startsWith('http://') || incomingUrl.startsWith('https://'))
    ) {
      validateRequestTarget(incomingUrl)
      url = new URL(incomingUrl).href
    } else {
      url = buildUrl(protocol, request.headers.host ?? 'localhost', incomingUrl)
    }
  } catch (e) {
    throw e instanceof RequestError ? e : new RequestError('Invalid URL', { cause: e })
  }
  const headers = newHeadersFromIncoming(request)
  return new Request(url, {
    headers,
    signal,
  })
}

export const setupWebSocket = (options: {
  server: ServerType
  fetchCallback: FetchCallback
  wss: WebSocketServerLike
}): void => {
  const { server, fetchCallback, wss } = options

  const waiterMap = new Map<
    IncomingMessage,
    {
      resolve: (ws: WebSocketLike) => void
      reject: (reason: Error) => void
      connectionSymbol: symbol
    }
  >()

  wss.on('connection', (ws, request) => {
    const waiter = waiterMap.get(request)
    if (waiter) {
      waiter.resolve(ws)
      waiterMap.delete(request)
    }
  })

  const rejectWaiter = (request: IncomingMessage) => {
    const waiter = waiterMap.get(request)
    if (waiter) {
      waiterMap.delete(request)
      waiter.reject(new Error('WebSocket handshake aborted'))
    }
  }

  const waitForWebSocket: WaitForWebSocket = (request, connectionSymbol) => {
    return new Promise<WebSocketLike>((resolve, reject) => {
      waiterMap.set(request, { resolve, reject, connectionSymbol })
    })
  }

  server.on('upgrade', async (request, socket: Duplex, head) => {
    // Nothing listens on the socket once Node hands it to this listener. Without an error
    // listener a connection reset is emitted as an unhandled 'error' event and crashes the
    // process, so attach it before anything is written to or awaited on the socket.
    const ignoreSocketError = () => {}
    socket.on('error', ignoreSocketError)

    if (request.headers.upgrade?.toLowerCase() !== 'websocket') {
      if (server.listenerCount('upgrade') === 1) {
        rejectUpgradeRequest(socket, 400)
      }
      return
    }

    // A closed socket leaves its waiter behind while the application handles the request.
    const abortController = new AbortController()
    let handled = false
    const reclaimWaiterOnClose = () => {
      rejectWaiter(request)
      if (!handled) {
        abortController.abort()
      }
    }
    socket.once('close', reclaimWaiterOnClose)

    const env: UpgradeBindings = {
      incoming: request,
      outgoing: undefined,
      wss,
      [WAIT_FOR_WEBSOCKET_SYMBOL]: waitForWebSocket,
    }

    let status = 400
    let responseHeaders: Headers | undefined
    try {
      const response = (await fetchCallback(
        createUpgradeRequest(request, abortController.signal),
        env as unknown as Parameters<FetchCallback>[1]
      )) as Response
      if (response instanceof Response) {
        status = response.status
        responseHeaders = response.headers
        // The body is never sent on an upgrade, so release what it holds, such as an open file.
        response.body?.cancel().catch(() => {})
      }
    } catch (error) {
      if (server.listenerCount('upgrade') === 1) {
        rejectUpgradeRequest(socket, error instanceof RequestError ? 400 : 500)
      }
      return
    } finally {
      handled = true
    }

    if (socket.destroyed) {
      rejectWaiter(request)
      return
    }

    const waiter = waiterMap.get(request)

    if (!waiter || waiter.connectionSymbol !== env[CONNECTION_SYMBOL_KEY]) {
      rejectWaiter(request)
      if (server.listenerCount('upgrade') === 1) {
        rejectUpgradeRequest(socket, status, responseHeaders)
      }
      return
    }

    const addResponseHeaders = (headers: string[]) => {
      appendResponseHeaders(headers, responseHeaders)
    }

    wss.on('headers', addResponseHeaders)
    try {
      wss.handleUpgrade(request, socket, head, (ws) => {
        socket.off('close', reclaimWaiterOnClose)
        socket.off('error', ignoreSocketError)
        wss.emit('connection', ws, request)
      })
    } finally {
      wss.off('headers', addResponseHeaders)
    }
  })

  server.on('close', () => {
    wss.close()
  })
}

export const upgradeWebSocket: UpgradeWebSocket<WebSocketLike, UpgradeWebSocketOptions> =
  defineWebSocketHelper(async (c, events, options) => {
    if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') {
      return
    }

    const env = c.env as UpgradeBindings
    const waitForWebSocket = env[WAIT_FOR_WEBSOCKET_SYMBOL]

    if (!waitForWebSocket || !env.incoming) {
      return new Response(null, { status: 500 })
    }

    const connectionSymbol = generateConnectionSymbol()
    env[CONNECTION_SYMBOL_KEY] = connectionSymbol
    ;(async () => {
      let ws: WebSocketLike
      try {
        ws = await waitForWebSocket(env.incoming, connectionSymbol)
      } catch {
        return
      }

      const messagesReceivedInStarting: [data: WebSocketData, isBinary: boolean][] = []
      const bufferMessage = (data: WebSocketData, isBinary: boolean) => {
        messagesReceivedInStarting.push([data, isBinary])
      }
      ws.on('message', bufferMessage)

      const ctx: WSContext<WebSocketLike> = {
        binaryType: 'arraybuffer',
        close(code, reason) {
          ws.close(code, reason)
        },
        protocol: ws.protocol,
        raw: ws,
        get readyState() {
          return ws.readyState
        },
        send(source, opts) {
          ws.send(source, {
            compress: opts?.compress,
          })
        },
        url: new URL(c.req.url),
      }

      try {
        events?.onOpen?.(new Event('open'), ctx)
      } catch (e) {
        ;(options?.onError ?? console.error)(e)
      }

      const handleMessage = (data: WebSocketData, isBinary: boolean) => {
        const datas = Array.isArray(data) ? data : [data]
        for (const data of datas) {
          try {
            events?.onMessage?.(
              new MessageEvent('message', {
                data: isBinary
                  ? data instanceof ArrayBuffer
                    ? data
                    : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
                  : typeof data === 'string'
                    ? data
                    : Buffer.from(data).toString('utf-8'),
              }),
              ctx
            )
          } catch (e) {
            ;(options?.onError ?? console.error)(e)
          }
        }
      }

      ws.off('message', bufferMessage)
      for (const message of messagesReceivedInStarting) {
        handleMessage(...message)
      }

      ws.on('message', (data, isBinary) => {
        handleMessage(data, isBinary)
      })

      ws.on('close', (code, reason) => {
        try {
          events?.onClose?.(new CloseEvent('close', { code, reason: reason.toString() }), ctx)
        } catch (e) {
          ;(options?.onError ?? console.error)(e)
        }
      })

      ws.on('error', (error) => {
        try {
          events?.onError?.(
            new ErrorEvent('error', {
              error,
            }),
            ctx
          )
        } catch (e) {
          ;(options?.onError ?? console.error)(e)
        }
      })
    })()

    return new Response()
  })
