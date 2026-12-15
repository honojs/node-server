import { Hono } from 'hono'
import type { Context } from 'hono'
import { WebSocket, WebSocketServer } from 'ws'
import { connect } from 'node:net'
import type { AddressInfo } from 'node:net'
import { createAdaptorServer, upgradeWebSocket } from '../src'

describe('WebSocket', () => {
  const startServer = (app: Hono) => {
    const wss = new WebSocketServer({ noServer: true })
    const server = createAdaptorServer({ fetch: app.fetch, websocket: { server: wss } })
    return new Promise<{ server: ReturnType<typeof createAdaptorServer>; address: AddressInfo }>(
      (resolve) => {
        server.listen(0, () => {
          resolve({ server, address: server.address() as AddressInfo })
        })
      }
    )
  }

  // Send a raw request-target: a WebSocket client would normalize backslashes first.
  const requestUpgrade = (
    address: AddressInfo,
    path: string,
    host = `127.0.0.1:${address.port}`
  ): Promise<string> =>
    new Promise((resolve, reject) => {
      const socket = connect(address.port, '127.0.0.1', () => {
        socket.write(
          `GET ${path} HTTP/1.1\r\n` +
            `Host: ${host}\r\n` +
            'Upgrade: websocket\r\n' +
            'Connection: Upgrade\r\n' +
            'Sec-WebSocket-Version: 13\r\n' +
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
            '\r\n'
        )
      })
      let response = ''
      socket.on('data', (chunk) => {
        response += chunk.toString('utf-8')
        if (response.includes('\r\n\r\n')) {
          socket.destroy()
          resolve(response.split('\r\n')[0])
        }
      })
      socket.once('error', reject)
      socket.once('close', () =>
        reject(new Error('Socket closed before receiving upgrade headers'))
      )
      socket.setTimeout(1_000, () => socket.destroy(new Error('WebSocket upgrade timed out')))
    })

  describe('backslashes in upgrade request-targets', () => {
    it.each([
      '/admin\\secret',
      '/public\\..\\admin/secret',
      '/public\\%2e%2e\\admin/secret',
      '/admin\\secret?next=public',
      '/public%3Fq=\\..\\admin/secret',
      'http://localhost/admin\\secret',
    ])('should return 400 before calling the application for %s', async (path) => {
      const app = new Hono()
      app.get(
        '/admin/*',
        upgradeWebSocket(() => ({}))
      )
      const fetchCallback = vi.spyOn(app, 'fetch')
      const { server, address } = await startServer(app)

      try {
        expect(await requestUpgrade(address, path)).toBe('HTTP/1.1 400 Bad Request')
        expect(fetchCallback).not.toHaveBeenCalled()
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    })

    it.each(['/admin%5Csecret', '/public%5c..%5cadmin/secret', '/public?q=\\admin\\secret'])(
      'should allow encoded backslashes and query backslashes in %s',
      async (path) => {
        const app = new Hono()
        app.get(
          '*',
          upgradeWebSocket(() => ({}))
        )
        const fetchCallback = vi.spyOn(app, 'fetch')
        const { server, address } = await startServer(app)

        try {
          expect(await requestUpgrade(address, path)).toBe('HTTP/1.1 101 Switching Protocols')
          expect(fetchCallback).toHaveBeenCalledOnce()
          expect(fetchCallback.mock.calls[0][0].url).toBe(`http://127.0.0.1:${address.port}${path}`)
        } finally {
          await new Promise<void>((resolve) => server.close(() => resolve()))
        }
      }
    )
  })

  it.each([
    ['/ws', 'exa[mple'],
    ['http://exa[mple/ws', 'example.com'],
  ])('should return 400 for an invalid URL (%s with Host %s)', async (path, host) => {
    const app = new Hono()
    app.get(
      '/ws',
      upgradeWebSocket(() => ({}))
    )
    const fetchCallback = vi.spyOn(app, 'fetch')
    const { server, address } = await startServer(app)

    try {
      expect(await requestUpgrade(address, path, host)).toBe('HTTP/1.1 400 Bad Request')
      expect(fetchCallback).not.toHaveBeenCalled()
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('should still return 500 when the fetch callback throws an unexpected error', async () => {
    const app = new Hono()
    vi.spyOn(app, 'fetch').mockImplementation(() => {
      throw new Error('Unexpected application error')
    })
    const { server, address } = await startServer(app)

    try {
      expect(await requestUpgrade(address, '/ws')).toBe('HTTP/1.1 500 Internal Server Error')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  const upgradeRequest = (port: number) =>
    'GET /ws HTTP/1.1\r\n' +
    `Host: 127.0.0.1:${port}\r\n` +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Version: 13\r\n' +
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
    '\r\n'

  describe('socket closed while the application is still running', () => {
    const startAppWithAsyncMiddleware = async () => {
      const app = new Hono()
      let handled = 0
      app.use('/ws', async (_c, next) => {
        await new Promise((resolve) => setTimeout(resolve, 50))
        await next()
      })
      app.get(
        '/ws',
        upgradeWebSocket(() => ({
          onOpen() {
            handled++
          },
        }))
      )
      const { server, address } = await startServer(app)
      return { server, address, handled: () => handled }
    }

    const sendUpgradeThen = (
      address: AddressInfo,
      end: (socket: ReturnType<typeof connect>) => void
    ) =>
      new Promise<void>((resolve) => {
        const socket = connect(address.port, '127.0.0.1', () => {
          socket.write(upgradeRequest(address.port), () => end(socket))
        })
        socket.on('error', () => {})
        socket.on('close', () => resolve())
      })

    it.each([
      ['a TCP reset', (socket: ReturnType<typeof connect>) => socket.resetAndDestroy()],
      ['a graceful close', (socket: ReturnType<typeof connect>) => socket.destroy()],
    ])('should survive %s during async middleware and keep serving', async (_name, end) => {
      const { server, address, handled } = await startAppWithAsyncMiddleware()

      try {
        await sendUpgradeThen(address, end)
        // let the middleware finish and the upgrade handler resume on the dead socket
        await new Promise((resolve) => setTimeout(resolve, 150))
        expect(handled()).toBe(0)

        const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws`)
        await new Promise<void>((resolve, reject) => {
          ws.on('open', () => resolve())
          ws.on('error', reject)
        })
        ws.close()
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(handled()).toBe(1)
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    })
  })

  describe('signal of the upgrade request', () => {
    const startAppRecordingAbort = async (
      handler: (c: Context, aborted: Promise<void>) => unknown
    ) => {
      const app = new Hono()
      const result = { aborted: false }
      let markStarted = () => {}
      const started = new Promise<void>((resolve) => (markStarted = resolve))
      let markAborted = () => {}
      const aborted = new Promise<void>((resolve) => (markAborted = resolve))
      app.get(
        '/ws',
        async (c, next) => {
          c.req.raw.signal.addEventListener('abort', () => {
            result.aborted = true
            markAborted()
          })
          markStarted()
          return ((await handler(c, aborted)) as Response | undefined) ?? next()
        },
        upgradeWebSocket(() => ({}))
      )
      const { server, address } = await startServer(app)
      return { server, address, result, started, aborted }
    }

    it('should abort when the client disconnects while the application is running', async () => {
      const { server, address, started, aborted } = await startAppRecordingAbort(
        (_c, aborted) => aborted
      )
      try {
        const socket = connect(address.port, '127.0.0.1', () => {
          socket.write(upgradeRequest(address.port))
        })
        await started
        socket.resetAndDestroy()
        await aborted
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    })

    it('should not abort when the socket closes after the application responded', async () => {
      const { server, address, result } = await startAppRecordingAbort((c) =>
        c.text('forbidden', 403)
      )
      try {
        expect(await requestUpgrade(address, '/ws')).toBe('HTTP/1.1 403 Forbidden')
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(result.aborted).toBe(false)
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    })
  })

  describe('request-target of the upgrade request', () => {
    const requestUpgrade = (address: AddressInfo, target: string, origin: string) =>
      new Promise<string>((resolve, reject) => {
        const socket = connect(address.port, '127.0.0.1', () => {
          socket.write(
            `GET ${target} HTTP/1.1\r\n` +
              `Host: 127.0.0.1:${address.port}\r\n` +
              `Origin: ${origin}\r\n` +
              'Upgrade: websocket\r\n' +
              'Connection: Upgrade\r\n' +
              'Sec-WebSocket-Version: 13\r\n' +
              'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
              '\r\n'
          )
        })
        let response = ''
        socket.on('data', (chunk) => {
          response += chunk.toString('utf-8')
          if (response.includes('\r\n\r\n')) {
            socket.destroy()
            resolve(response.split('\r\n')[0])
          }
        })
        socket.once('error', reject)
        socket.setTimeout(1_000, () => socket.destroy(new Error('upgrade timed out')))
      })

    const startAppWithOriginCheck = async () => {
      const app = new Hono()
      const seenUrls: string[] = []
      app.use('*', async (c, next) => {
        seenUrls.push(c.req.url)
        if (c.req.header('origin') !== new URL(c.req.url).origin) {
          return c.text('forbidden', 403)
        }
        await next()
      })
      app.get(
        '/ws',
        upgradeWebSocket(() => ({}))
      )
      const { server, address } = await startServer(app)
      return { server, address, seenUrls }
    }

    it('should keep the host from the Host header for a request-target starting with //', async () => {
      const { server, address, seenUrls } = await startAppWithOriginCheck()
      try {
        const status = await requestUpgrade(
          address,
          '//attacker.example/ws',
          'http://attacker.example'
        )
        expect(status).toBe('HTTP/1.1 403 Forbidden')
        expect(seenUrls).toEqual([`http://127.0.0.1:${address.port}//attacker.example/ws`])
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    })

    it('should accept a same-origin upgrade request', async () => {
      const { server, address, seenUrls } = await startAppWithOriginCheck()
      try {
        const status = await requestUpgrade(address, '/ws', `http://127.0.0.1:${address.port}`)
        expect(status).toBe('HTTP/1.1 101 Switching Protocols')
        expect(seenUrls).toEqual([`http://127.0.0.1:${address.port}/ws`])
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    })

    it('should still accept an absolute-form request-target', async () => {
      const { server, address, seenUrls } = await startAppWithOriginCheck()
      try {
        const status = await requestUpgrade(
          address,
          `http://127.0.0.1:${address.port}/ws`,
          `http://127.0.0.1:${address.port}`
        )
        expect(status).toBe('HTTP/1.1 101 Switching Protocols')
        expect(seenUrls).toEqual([`http://127.0.0.1:${address.port}/ws`])
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    })

    it('should reject a request-target that does not start with /', async () => {
      const { server, address } = await startAppWithOriginCheck()
      try {
        const status = await requestUpgrade(address, 'ws', `http://127.0.0.1:${address.port}`)
        expect(status).toBe('HTTP/1.1 400 Bad Request')
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    })
  })

  it('should connect with upgradeWebSocket without manual injection', async () => {
    const app = new Hono()

    app.get(
      '/ws',
      upgradeWebSocket(() => ({
        onMessage(event, ws) {
          ws.send(event.data as string)
        },
      }))
    )

    const { server, address } = await startServer(app)

    try {
      const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws`)
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => {
          ws.send('hello')
        })
        ws.once('message', (data) => {
          expect(data.toString()).toBe('hello')
          resolve()
        })
        ws.once('error', reject)
      })
      ws.close()
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('should reject WebSocket upgrade when route is not upgraded', async () => {
    const app = new Hono()
    app.get('/ws', (c) => c.text('ok'))

    const { server, address } = await startServer(app)

    try {
      const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws`)
      await new Promise<void>((resolve, reject) => {
        ws.once('unexpected-response', (_, response) => {
          expect(response.statusCode).toBe(200)
          resolve()
        })
        ws.once('open', () => reject(new Error('WebSocket must not be upgraded')))
        ws.once('error', () => resolve())
      })
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('should cancel the body of a response that is not an upgrade', async () => {
    const cancel = vi.fn()
    const app = new Hono()
    // such as a file stream from serveStatic
    app.get('/file', () => new Response(new ReadableStream({ cancel })))

    const { server, address } = await startServer(app)

    try {
      expect(await requestUpgrade(address, '/file')).toBe('HTTP/1.1 200 OK')
      for (let i = 0; i < 20 && cancel.mock.calls.length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(cancel).toHaveBeenCalledTimes(1)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('should forward response headers set by middleware on a successful upgrade', async () => {
    const app = new Hono()

    app.use(async (c, next) => {
      await next()
      c.header('x-auth-result', c.req.header('authorization') ? 'authorized' : 'missing')
    })
    app.get(
      '/ws',
      upgradeWebSocket(() => ({}))
    )

    const { server, address } = await startServer(app)

    try {
      const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws`, {
        headers: {
          authorization: 'Bearer token',
        },
      })
      const responseHeaders = await new Promise<Record<string, string | string[] | undefined>>(
        (resolve, reject) => {
          ws.once('upgrade', (response) => {
            resolve(response.headers)
          })
          ws.once('error', reject)
        }
      )
      expect(responseHeaders['x-auth-result']).toBe('authorized')
      ws.close()
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('should forward response headers when the upgrade is rejected', async () => {
    const app = new Hono()

    app.get(
      '/ws',
      () =>
        new Response(null, {
          status: 401,
          headers: {
            'x-auth-result': 'missing',
          },
        })
    )

    const { server, address } = await startServer(app)

    try {
      const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws`)
      const responseHeaders = await new Promise<Record<string, string | string[] | undefined>>(
        (resolve, reject) => {
          ws.once('unexpected-response', (_, response) => {
            resolve(response.headers)
          })
          ws.once('open', () => reject(new Error('WebSocket must not be upgraded')))
        }
      )
      expect(responseHeaders['x-auth-result']).toBe('missing')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  describe('upgrade requests for other protocols', () => {
    const requestUpgrade = (address: AddressInfo) =>
      new Promise<{ statusLine: string; closed: boolean }>((resolve, reject) => {
        const socket = connect(address.port, '127.0.0.1', () => {
          socket.write(
            'GET / HTTP/1.1\r\n' +
              `Host: 127.0.0.1:${address.port}\r\n` +
              'Connection: Upgrade, HTTP2-Settings\r\n' +
              'Upgrade: h2c\r\n' +
              'HTTP2-Settings: AAMAAABkAAQCAAAAAAIAAAAA\r\n' +
              '\r\n'
          )
        })
        let response = ''
        socket.on('data', (chunk) => {
          response += chunk.toString('utf-8')
        })
        socket.once('error', reject)
        socket.once('close', () => resolve({ statusLine: response.split('\r\n')[0], closed: true }))
        socket.setTimeout(1_000, () => {
          socket.destroy()
          reject(new Error('the server kept the socket open'))
        })
      })

    it('should reject the request and close the socket', async () => {
      const app = new Hono()
      const { server, address } = await startServer(app)
      try {
        const result = await requestUpgrade(address)
        expect(result).toEqual({ statusLine: 'HTTP/1.1 400 Bad Request', closed: true })
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    })

    it('should close the socket when the client sends more data after the response', async () => {
      const app = new Hono()
      const { server, address } = await startServer(app)
      try {
        const closed = await new Promise<boolean>((resolve) => {
          const socket = connect({ port: address.port, host: '127.0.0.1', allowHalfOpen: true })
          socket.on('connect', () => {
            socket.write(
              'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: foo\r\n\r\n'
            )
          })
          socket.on('error', () => {})
          socket.once('data', () => socket.end('x'))
          socket.on('end', () => {})
          socket.once('close', () => resolve(true))
          socket.setTimeout(1_000, () => {
            socket.destroy()
            resolve(false)
          })
        })
        expect(closed).toBe(true)
        const countConnections = () =>
          new Promise<number>((resolve) => server.getConnections((_, n) => resolve(n)))
        for (let i = 0; i < 20 && (await countConnections()) > 0; i++) {
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        expect(await countConnections()).toBe(0)
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    })

    it('should survive a connection reset right after the request', async () => {
      const app = new Hono()
      const { server, address } = await startServer(app)
      const onError = vi.fn()
      process.once('uncaughtException', onError)
      try {
        for (const delay of [0, 1, 50]) {
          const socket = connect(address.port, '127.0.0.1')
          socket.on('error', () => {})
          await new Promise<void>((resolve) => socket.once('connect', resolve))
          socket.write(
            'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: h2c\r\n\r\n'
          )
          await new Promise((resolve) => setTimeout(resolve, delay))
          socket.resetAndDestroy()
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
        expect(onError).not.toHaveBeenCalled()
      } finally {
        process.removeListener('uncaughtException', onError)
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    })

    it('should leave the request to another upgrade listener', async () => {
      const app = new Hono()
      const { server, address } = await startServer(app)
      server.on('upgrade', (_request, socket) => {
        socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n')
      })
      try {
        const result = await requestUpgrade(address)
        expect(result).toEqual({ statusLine: 'HTTP/1.1 426 Upgrade Required', closed: true })
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    })
  })

  it('should not block other upgrade listeners', async () => {
    const app = new Hono()
    const { server, address } = await startServer(app)
    const wss = new WebSocketServer({ noServer: true })

    server.on('upgrade', (request, socket, head) => {
      if (request.url !== '/custom') {
        return
      }
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request)
      })
    })

    try {
      const ws = new WebSocket(`ws://127.0.0.1:${address.port}/custom`)
      await new Promise<void>((resolve, reject) => {
        ws.once('open', resolve)
        ws.once('error', reject)
      })
      ws.close()
    } finally {
      wss.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('should call onError with the underlying error when the raw socket errors', async () => {
    const app = new Hono()
    const receivedError = new Error('boom')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let rawWs: any
    const onErrorCalled = new Promise<Event>((resolve) => {
      app.get(
        '/ws',
        upgradeWebSocket(() => ({
          onOpen(_evt, ws) {
            rawWs = ws.raw
          },
          onError(evt) {
            resolve(evt)
          },
        }))
      )
    })

    const { server, address } = await startServer(app)

    try {
      const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws`)
      await new Promise<void>((resolve, reject) => {
        ws.once('open', resolve)
        ws.once('error', reject)
      })

      rawWs.emit('error', receivedError)

      const evt = await onErrorCalled
      expect(evt).toBeInstanceOf(Event)
      expect((evt as ErrorEvent).error).toBe(receivedError)

      ws.close()
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('should not leak the request when a handshake is aborted by an invalid Sec-WebSocket-Key', async () => {
    let liveCount = 0
    const registry = new FinalizationRegistry(() => {
      liveCount--
    })

    const app = new Hono()
    app.use('/ws', async (c, next) => {
      liveCount++
      registry.register((c.env as { incoming: object }).incoming, 'incoming')
      await next()
    })
    app.get(
      '/ws',
      upgradeWebSocket(() => ({
        onOpen() {
          throw new Error('onOpen must not be called for an aborted handshake')
        },
      }))
    )

    const { server, address } = await startServer(app)

    try {
      const statusLine = await new Promise<string>((resolve, reject) => {
        const socket = connect(address.port, '127.0.0.1', () => {
          socket.write(
            'GET /ws HTTP/1.1\r\n' +
              `Host: 127.0.0.1:${address.port}\r\n` +
              'Upgrade: websocket\r\n' +
              'Connection: Upgrade\r\n' +
              'Sec-WebSocket-Version: 13\r\n' +
              'Sec-WebSocket-Key: not-a-valid-key\r\n' +
              '\r\n'
          )
        })
        socket.once('data', (chunk) => {
          socket.destroy()
          resolve(chunk.toString('utf-8').split('\r\n')[0])
        })
        socket.once('error', reject)
      })
      expect(statusLine).toContain('400')

      for (let i = 0; i < 20 && liveCount > 0; i++) {
        global.gc?.()
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(liveCount).toBe(0)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
