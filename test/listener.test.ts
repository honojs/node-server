import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  connect as http2Connect,
  constants as http2Constants,
  createServer as createHttp2Server,
} from 'node:http2'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { GlobalHeaders } from '../src/headers'
import { getRequestListener } from '../src/listener'
import { GlobalRequest, Request as LightweightRequest, RequestError } from '../src/request'
import { GlobalResponse, Response as LightweightResponse } from '../src/response'
import { requestServer, requestServerHttp2 } from './helpers/request'

const withTimeout = async <T>(promise: Promise<T>, message: string): Promise<T> => {
  let timeoutId: ReturnType<typeof setTimeout> | undefined

  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(new Error(message))
        }, 1_000)
      }),
    ])
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId)
    }
  }
}

const runRequestAndCollectOutgoingEvents = async (
  fetchCallback: Parameters<typeof getRequestListener>[0]
): Promise<{
  closeListenerCount: number
  response: Response
}> => {
  let closeListenerCount = 0
  const requestListener = getRequestListener(fetchCallback)
  const server = createServer(async (req, res) => {
    const originalOn = res.on.bind(res)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(res as any).on = ((event: string, listener: (...args: any[]) => void) => {
      if (event === 'close') {
        closeListenerCount++
      }
      return originalOn(event, listener)
    }) as typeof res.on

    await requestListener(req, res)
  })

  const response = await requestServer(server, { method: 'GET', path: '/' })
  return { closeListenerCount, response }
}

describe('Invalid request', () => {
  describe.each([
    {
      protocol: 'HTTP/1.1',
      createServer: (listener: ReturnType<typeof getRequestListener>) => createServer(listener),
      request: requestServer,
    },
    {
      protocol: 'HTTP/2',
      createServer: (listener: ReturnType<typeof getRequestListener>) =>
        createHttp2Server(listener),
      request: requestServerHttp2,
    },
  ])('backslashes over $protocol', ({ createServer, request }) => {
    it.each([
      '/admin\\secret',
      '/public\\..\\admin/secret',
      '/public\\%2e%2e\\admin/secret',
      '/admin\\secret?next=public',
    ])('should return 400 before calling the application for %s', async (path) => {
      const fetchCallback = vi.fn(() => new Response('admin handler reached'))
      const server = createServer(getRequestListener(fetchCallback))

      const res = await request(server, { method: 'GET', path })

      expect(res.status).toBe(400)
      expect(fetchCallback).not.toHaveBeenCalled()
    })

    it.each(['/admin%5Csecret', '/public?q=\\admin\\secret'])(
      'should preserve encoded backslashes and query backslashes in %s',
      async (path) => {
        const server = createServer(getRequestListener((req) => new Response(req.url)))

        const res = await request(server, { method: 'GET', path })

        expect(res.status).toBe(200)
        const url = new URL(await res.text())
        expect(url.pathname + url.search).toBe(path)
      }
    )
  })

  describe('backslashes in absolute-form request-targets', () => {
    it.each(['http://localhost/admin\\secret', 'https://localhost/public\\..\\admin/secret'])(
      'should return 400 before calling the application for %s',
      async (path) => {
        const fetchCallback = vi.fn(() => new Response('admin handler reached'))
        const server = createServer(getRequestListener(fetchCallback))

        const res = await requestServer(server, { method: 'GET', path })

        expect(res.status).toBe(400)
        expect(fetchCallback).not.toHaveBeenCalled()
      }
    )

    it.each(['http://localhost/admin%5Csecret', 'https://localhost/public?q=\\admin\\secret'])(
      'should preserve encoded backslashes and query backslashes in %s',
      async (path) => {
        const server = createServer(getRequestListener((req) => new Response(req.url)))

        const res = await requestServer(server, { method: 'GET', path })

        expect(res.status).toBe(200)
        expect(await res.text()).toBe(path)
      }
    )
  })

  describe('default error handler', () => {
    const requestListener = getRequestListener(vi.fn())
    const server = createServer(requestListener)

    it('Should return server error for a request w/o host header', async () => {
      const res = await requestServer(server, {
        method: 'GET',
        path: '/',
        headers: { host: '' },
        setHost: false,
      })
      expect(res.status).toBe(400)
    })

    it('Should return server error for a request invalid host header', async () => {
      const res = await requestServer(server, {
        method: 'GET',
        path: '/',
        headers: { host: 'a b' },
      })
      expect(res.status).toBe(400)
    })
  })

  describe('custom error handler', () => {
    const requestListener = getRequestListener(vi.fn(), {
      errorHandler: (e) => {
        if (e instanceof RequestError) {
          return new Response(e.message, { status: 400 })
        } else {
          return new Response('unknown error', { status: 500 })
        }
      },
    })
    const server = createServer(requestListener)

    it('should report a path backslash as a RequestError', async () => {
      const res = await requestServer(server, { method: 'GET', path: '/admin\\secret' })

      expect(res.status).toBe(400)
      expect(await res.text()).toBe('Backslash in request path')
    })

    it('Should return server error for a request w/o host header', async () => {
      const res = await requestServer(server, {
        method: 'GET',
        path: '/',
        headers: { host: '' },
        setHost: false,
      })
      expect(res.status).toBe(400)
    })

    it('Should return server error for a request invalid host header', async () => {
      const res = await requestServer(server, {
        method: 'GET',
        path: '/',
        headers: { host: 'a b' },
      })
      expect(res.status).toBe(400)
    })

    it('Should return server error for host header with path', async () => {
      const res = await requestServer(server, {
        method: 'GET',
        path: '/',
        headers: { host: 'a/b' },
      })
      expect(res.status).toBe(400)
    })
  })

  describe('default hostname', () => {
    const requestListener = getRequestListener(() => new Response('ok'), {
      hostname: 'example.com',
    })
    const server = createServer(requestListener)

    it('Should return 200 for a request w/o host header', async () => {
      const res = await requestServer(server, {
        method: 'GET',
        path: '/',
        headers: { host: '' },
        setHost: false,
      })
      expect(res.status).toBe(200)
    })

    it('Should return server error for a request invalid host header', async () => {
      const res = await requestServer(server, {
        method: 'GET',
        path: '/',
        headers: { host: 'a b' },
      })
      expect(res.status).toBe(400)
    })
  })

  describe('malformed body response', () => {
    const malformedResponse = {
      body: 'content',
    }
    const requestListener = getRequestListener(() => malformedResponse, {
      hostname: 'example.com',
    })
    const server = createServer(requestListener)

    it('Should return a 500 for a malformed response', async () => {
      const res = await requestServer(server, { method: 'GET', path: '/' })
      expect(res.status).toBe(500)
    })
  })
})

describe('Response body errors - native Response', () => {
  const requestListener = getRequestListener((req) => {
    const path = new URL(req.url).pathname
    return new GlobalResponse(
      new ReadableStream({
        start(controller) {
          if (path === '/after-chunk') {
            controller.enqueue(new TextEncoder().encode('partial'))
          }
          controller.error(new Error('internal detail'))
        },
      })
    )
  })
  const server = createServer(requestListener)

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('Should not send a complete empty 200 when the body fails before its first chunk', async () => {
    const res = await requestServer(server, { method: 'GET', path: '/' })
    expect(res.status).toBe(500)
    expect(await res.text()).toBe('Internal Server Error')
  })

  it('Should not send a complete partial 200 when the body fails during the early read', async () => {
    const res = await requestServer(server, { method: 'GET', path: '/after-chunk' })
    expect(res.status).toBe(500)
    expect(await res.text()).toBe('Internal Server Error')
  })
})

describe('Response headers', () => {
  const requestListener = getRequestListener(() => new Response(null), {
    hostname: 'example.com',
  })
  const server = createServer(requestListener)

  it('Should not set content-type for a null body response', async () => {
    const res = await requestServer(server, { method: 'GET', path: '/' })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBeNull()
    expect(await res.text()).toBe('')
  })
})

describe('Invalid response header value', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each([
    ['sync', () => new LightweightResponse('ok', { headers: { 'x-name': 'a\x01b' } })],
    ['async', async () => new LightweightResponse('ok', { headers: { 'x-name': 'a\x01b' } })],
  ])('Should return a 500 for a %s response', async (_, fetchCallback) => {
    const server = createServer(getRequestListener(fetchCallback))
    const res = await requestServer(server, { method: 'GET', path: '/' })
    expect(res.status).toBe(500)
  })
})

describe('Error handling - sync fetchCallback', () => {
  const fetchCallback = vi.fn(() => {
    throw new Error('thrown error')
  })
  const errorHandler = vi.fn()

  const requestListener = getRequestListener(fetchCallback, { errorHandler })

  const server = createServer(async (req, res) => {
    await requestListener(req, res)

    if (!res.writableEnded) {
      res.writeHead(500, { 'Content-Type': 'text/plain' })
      res.end('error handler did not return a response')
    }
  })

  beforeEach(() => {
    errorHandler.mockReset()
  })

  it('Should set the response if error handler returns a response', async () => {
    errorHandler.mockImplementationOnce((err: Error) => {
      return new Response(`${err}`, { status: 500, headers: { 'my-custom-header': 'hi' } })
    })

    const res = await requestServer(server, { method: 'GET', path: '/throw-error' })
    expect(res.status).toBe(500)
    expect(res.headers.get('my-custom-header')).toBe('hi')
    expect(await res.text()).toBe('Error: thrown error')
  })

  it('Should not set the response if the error handler does not return a response', async () => {
    errorHandler.mockImplementationOnce(() => {
      // do something else, such as passing error to vite next middleware, etc
    })

    const res = await requestServer(server, { method: 'GET', path: '/throw-error' })
    expect(errorHandler).toHaveBeenCalledTimes(1)
    expect(res.status).toBe(500)
    expect(await res.text()).toBe('error handler did not return a response')
  })
})

describe('Error handling - async fetchCallback', () => {
  const fetchCallback = vi.fn(async () => {
    throw new Error('thrown error')
  })
  const errorHandler = vi.fn()

  const requestListener = getRequestListener(fetchCallback, { errorHandler })

  const server = createServer(async (req, res) => {
    await requestListener(req, res)

    if (!res.writableEnded) {
      res.writeHead(500, { 'Content-Type': 'text/plain' })
      res.end('error handler did not return a response')
    }
  })

  beforeEach(() => {
    errorHandler.mockReset()
  })

  it('Should set the response if error handler returns a response', async () => {
    errorHandler.mockImplementationOnce((err: Error) => {
      return new Response(`${err}`, { status: 500, headers: { 'my-custom-header': 'hi' } })
    })

    const res = await requestServer(server, { method: 'GET', path: '/throw-error' })
    expect(res.status).toBe(500)
    expect(res.headers.get('my-custom-header')).toBe('hi')
    expect(await res.text()).toBe('Error: thrown error')
  })

  it('Should not set the response if the error handler does not return a response', async () => {
    errorHandler.mockImplementationOnce(() => {
      // do something else, such as passing error to vite next middleware, etc
    })

    const res = await requestServer(server, { method: 'GET', path: '/throw-error' })
    expect(errorHandler).toHaveBeenCalledTimes(1)
    expect(res.status).toBe(500)
    expect(await res.text()).toBe('error handler did not return a response')
  })
})

describe('Abort request', () => {
  let onAbort: (req: Request) => void
  let reqReadyResolve: () => void
  let reqReadyPromise: Promise<void>
  const fetchCallback = async (req: Request) => {
    req.signal.addEventListener('abort', () => onAbort(req))
    reqReadyResolve?.()
    await new Promise(() => {}) // never resolve
  }

  const requestListener = getRequestListener(fetchCallback)

  const server = createServer(async (req, res) => {
    await requestListener(req, res)
  })

  beforeEach(() => {
    reqReadyPromise = new Promise<void>((r) => {
      reqReadyResolve = r
    })
  })

  it.each(['get', 'put', 'patch', 'delete'] as const)(
    'should emit an abort event when the nodejs %s request is aborted',
    async (method) => {
      const requests: Request[] = []
      const abortedPromise = new Promise<void>((resolve) => {
        onAbort = (req) => {
          requests.push(req)
          resolve()
        }
      })

      const controller = new AbortController()
      const resPromise = requestServer(server, {
        method: method.toUpperCase(),
        path: '/abort',
        signal: controller.signal,
      }).catch(() => {})

      await reqReadyPromise

      controller.abort()

      await abortedPromise
      await resPromise

      expect(requests).toHaveLength(1)
      const abortedReq = requests[0]
      expect(abortedReq).toBeInstanceOf(Request)
      expect(abortedReq.signal.aborted).toBe(true)
    }
  )

  it.each(['get', 'post', 'head', 'patch', 'delete', 'put'] as const)(
    'should emit an abort event when the nodejs request is aborted on multiple %s requests',
    async (method) => {
      const requests: Request[] = []

      {
        const abortedPromise = new Promise<void>((resolve) => {
          onAbort = (req) => {
            requests.push(req)
            resolve()
          }
        })

        reqReadyPromise = new Promise<void>((r) => {
          reqReadyResolve = r
        })

        const controller = new AbortController()
        const resPromise = requestServer(server, {
          method: method.toUpperCase(),
          path: '/abort',
          signal: controller.signal,
        }).catch(() => {})

        await reqReadyPromise

        controller.abort()

        await abortedPromise
        await resPromise
      }

      expect(requests).toHaveLength(1)

      for (const abortedReq of requests) {
        expect(abortedReq).toBeInstanceOf(Request)
        expect(abortedReq.signal.aborted).toBe(true)
      }

      {
        const abortedPromise = new Promise<void>((resolve) => {
          onAbort = (req) => {
            requests.push(req)
            resolve()
          }
        })

        reqReadyPromise = new Promise<void>((r) => {
          reqReadyResolve = r
        })

        const controller = new AbortController()
        const resPromise = requestServer(server, {
          method: method.toUpperCase(),
          path: '/abort',
          signal: controller.signal,
        }).catch(() => {})

        await reqReadyPromise

        controller.abort()

        await abortedPromise
        await resPromise
      }

      expect(requests).toHaveLength(2)

      for (const abortedReq of requests) {
        expect(abortedReq).toBeInstanceOf(Request)
        expect(abortedReq.signal.aborted).toBe(true)
      }
    }
  )

  it('should handle request abort without requestCache', async () => {
    const fetchCallback = async () => {
      // NOTE: we don't req.signal
      await new Promise(() => {}) // never resolve
    }
    const requestListener = getRequestListener(fetchCallback)
    const server = createServer(requestListener)
    const req = requestServer(server, {
      method: 'POST',
      path: '/abort',
      signal: AbortSignal.timeout(1),
    })
    await expect(req).rejects.toThrow()
  })

  it('should cancel the response body when the client disconnects before the response', async () => {
    let resolveCancelled!: () => void
    const cancelled = new Promise<void>((r) => {
      resolveCancelled = r
    })

    const server = createServer(
      getRequestListener(async (req: Request) => {
        await new Promise((r) => req.signal.addEventListener('abort', r))
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('data: first\n\n'))
            },
            cancel() {
              resolveCancelled()
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        )
      })
    )

    await requestServer(server, {
      method: 'GET',
      path: '/abort',
      signal: AbortSignal.timeout(50),
    }).catch(() => {})

    await withTimeout(cancelled, 'response body was not cancelled')
  })

  it.each(['stream', 'session'] as const)(
    'should emit an abort event when an HTTP/2 client closes the %s',
    async (target) => {
      let resolveReady!: () => void
      const ready = new Promise<void>((r) => {
        resolveReady = r
      })
      let resolveAborted!: (req: Request) => void
      const aborted = new Promise<Request>((r) => {
        resolveAborted = r
      })

      const server = createHttp2Server(
        getRequestListener(async (req: Request) => {
          req.signal.addEventListener('abort', () => resolveAborted(req))
          resolveReady()
          await new Promise(() => {}) // never resolve
        })
      )
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
      const { port } = server.address() as AddressInfo
      const client = http2Connect(`http://127.0.0.1:${port}`)

      try {
        const stream = client.request({ ':path': '/abort' })
        stream.on('error', () => {})
        await withTimeout(ready, 'request did not reach the handler')

        if (target === 'stream') {
          stream.close(http2Constants.NGHTTP2_CANCEL)
        } else {
          client.destroy()
        }

        const req = await withTimeout(aborted, 'abort signal did not fire')
        expect(req.signal.aborted).toBe(true)
      } finally {
        client.destroy()
        await new Promise<void>((r) => server.close(() => r()))
      }
    }
  )
})

describe.each([
  ['native', GlobalResponse],
  ['cached', LightweightResponse],
] as const)('HTTP/2 response body cancellation - %s', (_name, ResponseClass) => {
  it.each(['stream', 'session'] as const)(
    'should cancel a body returned after the client closes the %s',
    async (target) => {
      let resolveReady!: () => void
      const ready = new Promise<void>((r) => {
        resolveReady = r
      })
      let resolveCancelled!: () => void
      const cancelled = new Promise<void>((r) => {
        resolveCancelled = r
      })
      let resolveHandled!: () => void
      const handled = new Promise<void>((r) => {
        resolveHandled = r
      })
      let assertListenersClean!: () => void
      const cancel = vi.fn(resolveCancelled)
      const requestListener = getRequestListener(async (_req, { outgoing }) => {
        // Wait for the actual response close event, not just the client's reset.
        const closed = new Promise<void>((r) => outgoing.once('close', r))
        resolveReady()
        await closed
        const closeListeners = outgoing.listeners('close')
        const errorListeners = outgoing.listeners('error')
        assertListenersClean = () => {
          expect(outgoing.listeners('close')).toEqual(closeListeners)
          expect(outgoing.listeners('error')).toEqual(errorListeners)
        }
        return new ResponseClass(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('first chunk'))
            },
            cancel,
          })
        )
      })
      const server = createHttp2Server(async (req, res) => {
        await requestListener(req, res)
        resolveHandled()
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
      const { port } = server.address() as AddressInfo
      const client = http2Connect(`http://127.0.0.1:${port}`)

      try {
        const stream = client.request({ ':path': '/' })
        stream.on('error', () => {})
        await withTimeout(ready, 'request did not reach the handler')
        if (target === 'stream') {
          stream.close(http2Constants.NGHTTP2_CANCEL)
        } else {
          client.destroy()
        }

        await withTimeout(cancelled, 'late response body was not cancelled')
        await withTimeout(handled, 'request listener did not finish')
        expect(cancel).toHaveBeenCalledTimes(1)
        expect(cancel).toHaveBeenCalledWith(undefined)
        assertListenersClean()
      } finally {
        client.destroy()
        await new Promise<void>((r) => server.close(() => r()))
      }
    }
  )

  it('should cancel after the client receives a prefix and resets the stream', async () => {
    let resolveCancelled!: () => void
    const cancelled = new Promise<void>((r) => {
      resolveCancelled = r
    })
    let resolveHandled!: () => void
    const handled = new Promise<void>((r) => {
      resolveHandled = r
    })
    const cancel = vi.fn(resolveCancelled)
    const requestListener = getRequestListener(
      () =>
        new ResponseClass(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('prefix'))
            },
            cancel,
          })
        )
    )
    const server = createHttp2Server(async (req, res) => {
      await requestListener(req, res)
      resolveHandled()
    })
    let client: ReturnType<typeof http2Connect> | undefined

    try {
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
      const { port } = server.address() as AddressInfo
      client = http2Connect(`http://127.0.0.1:${port}`)
      const stream = client.request({ ':path': '/' })
      stream.on('error', () => {})
      const prefix = new Promise<Buffer>((r) => stream.once('data', r))
      expect((await withTimeout(prefix, 'response prefix was not received')).toString()).toBe(
        'prefix'
      )
      stream.close(http2Constants.NGHTTP2_CANCEL)

      await withTimeout(cancelled, 'streaming response body was not cancelled')
      await withTimeout(handled, 'request listener did not finish')
      expect(cancel).toHaveBeenCalledTimes(1)
      expect(cancel).toHaveBeenCalledWith(undefined)
    } finally {
      client?.destroy()
      if (server.listening) {
        await new Promise<void>((r) => server.close(() => r()))
      }
    }
  })

  it('should send a complete body without cancelling it', async () => {
    const cancel = vi.fn()
    const server = createHttp2Server(
      getRequestListener(
        () =>
          new ResponseClass(
            new ReadableStream({
              async pull(controller) {
                await new Promise<void>((resolve) => setImmediate(resolve))
                controller.enqueue(new TextEncoder().encode('complete body'))
                controller.close()
              },
              cancel,
            })
          )
      )
    )

    const response = await requestServerHttp2(server, { path: '/' })
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('complete body')
    expect(cancel).not.toHaveBeenCalled()
  })
})

describe('HTTP/2 response when the request body is not read', () => {
  const responseBody = 'a'.repeat(1024 * 1024) // larger than the flow control window

  it.each([
    { name: 'DELETE without a body', method: 'DELETE', bodySize: 0, endRequest: true },
    { name: 'POST with a small body', method: 'POST', bodySize: 5, endRequest: true },
    { name: 'POST with a large body', method: 'POST', bodySize: 200_000, endRequest: true },
    { name: 'POST with an unfinished body', method: 'POST', bodySize: 5, endRequest: false },
  ])(
    'should send the whole response and close the stream - $name',
    async ({ method, bodySize, endRequest }) => {
      const server = createHttp2Server(getRequestListener(() => new Response(responseBody)))
      const serverStreamClosed = new Promise<void>((r) => {
        server.once('stream', (stream) => stream.once('close', r))
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
      const { port } = server.address() as AddressInfo
      const client = http2Connect(`http://127.0.0.1:${port}`)

      try {
        const stream = client.request({ ':method': method, ':path': '/' }, { endStream: false })
        const closed = new Promise<void>((r) => stream.once('close', r))
        let received = 0
        stream.on('data', (chunk: Buffer) => {
          received += chunk.length
        })
        if (bodySize) {
          stream.write(Buffer.alloc(bodySize))
        }
        if (endRequest) {
          stream.end()
        }

        await withTimeout(serverStreamClosed, 'server stream was not closed')
        await withTimeout(closed, 'client stream was not closed')
        expect(received).toBe(responseBody.length)
        expect(stream.rstCode).toBe(http2Constants.NGHTTP2_NO_ERROR)
      } finally {
        client.destroy()
        await new Promise<void>((r) => server.close(() => r()))
      }
    }
  )
})

it('should cancel an HTTP/2 body when the client closes during the native pre-read', async () => {
  let resolvePreRead!: () => void
  const preRead = new Promise<void>((r) => {
    resolvePreRead = r
  })
  let resolveClosed!: () => void
  const closed = new Promise<void>((r) => {
    resolveClosed = r
  })
  let resolveCancelled!: () => void
  const cancelled = new Promise<void>((r) => {
    resolveCancelled = r
  })
  let resolveHandled!: () => void
  const handled = new Promise<void>((r) => {
    resolveHandled = r
  })
  const cancel = vi.fn(resolveCancelled)
  const scheduleTimeout = global.setTimeout
  let restoreTimer = () => {}
  let assertListenersClean!: () => void
  const requestListener = getRequestListener((_req, { outgoing }) => {
    outgoing.once('close', () => {
      const closeListeners = outgoing.listeners('close')
      const errorListeners = outgoing.listeners('error')
      assertListenersClean = () => {
        expect(outgoing.listeners('close')).toEqual(closeListeners)
        expect(outgoing.listeners('error')).toEqual(errorListeners)
      }
      resolveClosed()
    })
    const response = new GlobalResponse(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('first chunk'))
        },
        cancel,
      })
    )
    // Install only after connection setup, and intercept just the first pre-read tick.
    const timer = vi.spyOn(global, 'setTimeout').mockImplementation((callback, delay, ...args) => {
      if (delay === undefined) {
        timer.mockRestore()
        resolvePreRead()
        return scheduleTimeout(() => void closed.then(() => callback(...args)), 0)
      }
      return scheduleTimeout(callback, delay, ...args)
    })
    restoreTimer = () => timer.mockRestore()
    return response
  })
  const server = createHttp2Server(async (req, res) => {
    await requestListener(req, res)
    resolveHandled()
  })
  let client: ReturnType<typeof http2Connect> | undefined

  try {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const { port } = server.address() as AddressInfo
    client = http2Connect(`http://127.0.0.1:${port}`)
    const stream = client.request({ ':path': '/' })
    stream.on('error', () => {})
    await withTimeout(preRead, 'native response did not reach the pre-read tick')
    stream.close(http2Constants.NGHTTP2_CANCEL)
    await withTimeout(closed, 'response did not close')
    await withTimeout(cancelled, 'response body was not cancelled after the pre-read')
    await withTimeout(handled, 'request listener did not finish')
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(cancel).toHaveBeenCalledWith(undefined)
    assertListenersClean()
  } finally {
    restoreTimer()
    client?.destroy()
    if (server.listening) {
      await new Promise<void>((r) => server.close(() => r()))
    }
  }
})

describe('Abort request - error path', () => {
  const runAbortDuringErrorHandlerCase = async (mode: 'sync' | 'async') => {
    let capturedReq: Request | undefined
    let resolveAborted!: () => void
    const abortedPromise = new Promise<void>((r) => {
      resolveAborted = r
    })

    let resolveErrorHandlerStarted!: () => void
    const errorHandlerStarted = new Promise<void>((r) => {
      resolveErrorHandlerStarted = r
    })

    const onRequest = (req: Request) => {
      capturedReq = req
      req.signal.addEventListener('abort', resolveAborted)
    }

    const fetchCallback =
      mode === 'sync'
        ? (req: Request) => {
            onRequest(req)
            throw new Error('sync error')
          }
        : async (req: Request) => {
            onRequest(req)
            throw new Error('async error')
          }

    const errorHandler = async () => {
      resolveErrorHandlerStarted()
      await new Promise<void>(() => {}) // never resolves — client will disconnect first
    }

    const requestListener = getRequestListener(fetchCallback, { errorHandler })
    const server = createServer(requestListener)

    const controller = new AbortController()
    const resPromise = requestServer(server, {
      method: 'GET',
      path: '/',
      signal: controller.signal,
    }).catch(() => {})
    await withTimeout(errorHandlerStarted, 'error handler did not start')
    controller.abort()
    await withTimeout(abortedPromise, 'request abort did not propagate')
    expect(capturedReq?.signal.aborted).toBe(true)
    await resPromise
  }

  it.each(['sync', 'async'] as const)(
    'should abort request signal when client disconnects while async error handler is running after %s',
    async (mode) => {
      await runAbortDuringErrorHandlerCase(mode)
    }
  )
})

describe('Abort request - cacheable response path', () => {
  it.each([
    ['string', () => new Response('fast path')],
    ['Uint8Array', () => new Response(new TextEncoder().encode('fast path'))],
    ['null', () => new Response(null, { status: 204 })],
  ] as const)(
    'should avoid attaching a close listener for sync immediate cacheable %s responses',
    async (_type, createResponse) => {
      const { closeListenerCount, response } = await runRequestAndCollectOutgoingEvents(() =>
        createResponse()
      )

      expect(closeListenerCount).toBe(0)

      if (response.status === 204) {
        expect(response.body).toBeNull()
      } else {
        expect(await response.text()).toBe('fast path')
      }
    }
  )

  it('should use the type of a Blob body as the default Content-Type', async () => {
    const { response } = await runRequestAndCollectOutgoingEvents(
      () => new Response(new Blob(['blob-body'], { type: 'image/png' }))
    )

    expect(response.headers.get('content-type')).toBe('image/png')
    expect(await response.text()).toBe('blob-body')
  })

  it('should attach a close listener and send the body for sync Blob responses', async () => {
    const { closeListenerCount, response } = await runRequestAndCollectOutgoingEvents(
      () =>
        new Response(new Blob(['blob-body']), {
          headers: {
            'content-type': 'text/plain; charset=UTF-8',
          },
        })
    )

    expect(closeListenerCount).toBe(1)
    expect(await response.text()).toBe('blob-body')
  })

  it('should abort request signal when client disconnects during sync cacheable ReadableStream response', async () => {
    let resolveAborted!: () => void
    const abortedPromise = new Promise<void>((r) => {
      resolveAborted = r
    })

    let capturedReq: Request | undefined
    let resolveStreamConstructed!: () => void
    const streamConstructed = new Promise<void>((r) => {
      resolveStreamConstructed = r
    })

    const fetchCallback = (req: Request) => {
      capturedReq = req
      req.signal.addEventListener('abort', resolveAborted)

      const body = new ReadableStream({
        start() {
          resolveStreamConstructed()
        },
        async pull() {
          await new Promise<void>(() => {}) // never resolves — client will disconnect first
        },
      })

      return new Response(body)
    }

    const requestListener = getRequestListener(fetchCallback)
    const server = createServer(requestListener)

    const controller = new AbortController()
    const resPromise = requestServer(server, {
      method: 'GET',
      path: '/',
      signal: controller.signal,
    }).catch(() => {})
    await withTimeout(streamConstructed, 'stream body was not constructed')
    controller.abort()
    await withTimeout(abortedPromise, 'request abort did not propagate for cacheable stream')
    expect(capturedReq?.signal.aborted).toBe(true)
    await resPromise
  })
})

describe('Non-standard incoming request', () => {
  class MockSocket extends EventEmitter {
    remoteAddress = '127.0.0.1'
    remotePort = 44936
  }

  class MockIncomingMessage extends Readable {
    method = 'POST'
    url = '/'
    headers = { host: 'localhost' }
    rawHeaders = ['host', 'localhost']

    constructor(readonly socket: EventEmitter = new MockSocket()) {
      super()
    }

    _read() {
      // The body is never pushed and never ends, so draining cannot complete
      // and the drain timeout is guaranteed to fire.
    }
  }

  class MockServerResponse extends EventEmitter {
    headersSent = false
    writableFinished = false

    writeHead() {
      this.headersSent = true
      return this
    }

    end() {
      this.writableFinished = true
      this.emit('finish')
      this.emit('close')
      return this
    }
  }

  it('Should not throw when the drain timeout fires on a socket without destroySoon', async () => {
    vi.useFakeTimers()

    try {
      const requestListener = getRequestListener(() => new LightweightResponse('ok'))
      await requestListener(
        new MockIncomingMessage() as unknown as IncomingMessage,
        new MockServerResponse() as unknown as ServerResponse
      )

      // The drain timeout fires on a timer, so a throw here is an uncatchable
      // uncaughtException for the caller.
      expect(() => vi.advanceTimersByTime(1_000)).not.toThrow()
    } finally {
      vi.useRealTimers()
    }
  })

  it('Should destroy a socket that implements destroy but not destroySoon', async () => {
    vi.useFakeTimers()

    try {
      // Duplex-based fakes provide the standard stream teardown method only.
      class DuplexLikeSocket extends MockSocket {
        destroy = vi.fn()
      }
      const socket = new DuplexLikeSocket()

      const requestListener = getRequestListener(() => new LightweightResponse('ok'))
      await requestListener(
        new MockIncomingMessage(socket) as unknown as IncomingMessage,
        new MockServerResponse() as unknown as ServerResponse
      )
      vi.advanceTimersByTime(1_000)

      expect(socket.destroy).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('overrideGlobalObjects', () => {
  const fetchCallback = vi.fn()

  beforeEach(() => {
    Object.defineProperty(global, 'Headers', {
      value: GlobalHeaders,
      writable: true,
    })
    Object.defineProperty(global, 'Request', {
      value: GlobalRequest,
      writable: true,
    })
    Object.defineProperty(global, 'Response', {
      value: GlobalResponse,
      writable: true,
    })
  })

  describe('default', () => {
    it('Should be overridden', () => {
      getRequestListener(fetchCallback)
      expect(global.Headers).toBe(GlobalHeaders)
      expect(global.Request).toBe(LightweightRequest)
      expect(global.Response).toBe(LightweightResponse)
    })
  })

  describe('overrideGlobalObjects: true', () => {
    it('Should be overridden', () => {
      getRequestListener(fetchCallback, {
        overrideGlobalObjects: true,
      })
      expect(global.Headers).toBe(GlobalHeaders)
      expect(global.Request).toBe(LightweightRequest)
      expect(global.Response).toBe(LightweightResponse)
    })
  })

  describe('overrideGlobalObjects: false', () => {
    it('Should not be overridden', () => {
      getRequestListener(fetchCallback, {
        overrideGlobalObjects: false,
      })
      expect(global.Headers).toBe(GlobalHeaders)
      expect(global.Request).toBe(GlobalRequest)
      expect(global.Response).toBe(GlobalResponse)
    })
  })
})
