import type { Context, MiddlewareHandler } from 'hono'
import { Hono } from 'hono'
import { describe, it, expect, expectTypeOf, vi } from 'vite-plus/test'
import http, { createServer } from 'node:http'
import http2 from 'node:http2'
import type { AddressInfo } from 'node:net'
import { earlyHints } from '../src/early-hints'
import { getRequestListener } from '../src/listener'

describe('HTTP/1.1 Early Hints Middleware', () => {
  it('should send a 103 early hints response before the final response using a string link', async () => {
    const app = new Hono()
    app.use(
      '*',
      earlyHints({
        link: '</style.css>; rel=preload; as=style',
      })
    )
    app.get('/', (c) => c.text('Hello Early Hints'))

    const server = createServer(getRequestListener(app.fetch))

    await new Promise<void>((resolve, reject) => {
      server.listen(0, () => {
        const address = server.address() as AddressInfo
        const port = address.port

        const req = http.request(
          {
            port,
            path: '/',
          },
          (res) => {
            let body = ''
            res.on('data', (chunk) => (body += chunk))
            res.on('end', () => {
              try {
                expect(res.statusCode).toBe(200)
                expect(body).toBe('Hello Early Hints')
                expect(earlyHintReceived).toBe(true)
                server.close((err) => (err ? reject(err) : resolve()))
              } catch (err) {
                server.close()
                reject(err)
              }
            })
            res.on('error', (err) => {
              server.close()
              reject(err)
            })
          }
        )

        let earlyHintReceived = false
        req.on('information', (info) => {
          try {
            expect(info.statusCode).toBe(103)
            expect(info.headers.link).toBe('</style.css>; rel=preload; as=style')
            earlyHintReceived = true
          } catch (err) {
            server.close()
            reject(err)
          }
        })

        req.on('error', (err) => {
          server.close()
          reject(err)
        })
        req.end()
      })
    })
  })

  it('should send early hints with an array of link headers', async () => {
    const app = new Hono()
    app.use(
      '*',
      earlyHints({
        link: ['</style.css>; rel=preload; as=style', '</script.js>; rel=preload; as=script'],
      })
    )
    app.get('/', (c) => c.text('Hello Middleware'))

    const server = createServer(getRequestListener(app.fetch))

    await new Promise<void>((resolve, reject) => {
      server.listen(0, () => {
        const address = server.address() as AddressInfo
        const port = address.port

        const req = http.request(
          {
            port,
            path: '/',
          },
          (res) => {
            let body = ''
            res.on('data', (chunk) => (body += chunk))
            res.on('end', () => {
              try {
                expect(res.statusCode).toBe(200)
                expect(body).toBe('Hello Middleware')
                expect(earlyHintReceived).toBe(true)
                server.close((err) => (err ? reject(err) : resolve()))
              } catch (err) {
                server.close()
                reject(err)
              }
            })
            res.on('error', (err) => {
              server.close()
              reject(err)
            })
          }
        )

        let earlyHintReceived = false
        req.on('information', (info) => {
          try {
            expect(info.statusCode).toBe(103)
            expect(info.headers.link).toBe(
              '</style.css>; rel=preload; as=style, </script.js>; rel=preload; as=script'
            )
            earlyHintReceived = true
          } catch (err) {
            server.close()
            reject(err)
          }
        })

        req.on('error', (err) => {
          server.close()
          reject(err)
        })
        req.end()
      })
    })
  })

  it('should evaluate dynamic link function with Context', async () => {
    const app = new Hono()
    app.use(
      '*',
      earlyHints({
        link: (c) =>
          c.req.query('theme') === 'dark'
            ? '</dark.css>; rel=preload; as=style'
            : '</light.css>; rel=preload; as=style',
      })
    )
    app.get('/', (c) => c.text('Hello Dynamic'))

    const server = createServer(getRequestListener(app.fetch))

    await new Promise<void>((resolve, reject) => {
      server.listen(0, () => {
        const address = server.address() as AddressInfo
        const port = address.port

        const req = http.request(
          {
            port,
            path: '/?theme=dark',
          },
          (res) => {
            let body = ''
            res.on('data', (chunk) => (body += chunk))
            res.on('end', () => {
              try {
                expect(res.statusCode).toBe(200)
                expect(body).toBe('Hello Dynamic')
                expect(earlyHintReceived).toBe(true)
                server.close((err) => (err ? reject(err) : resolve()))
              } catch (err) {
                server.close()
                reject(err)
              }
            })
            res.on('error', (err) => {
              server.close()
              reject(err)
            })
          }
        )

        let earlyHintReceived = false
        req.on('information', (info) => {
          try {
            expect(info.statusCode).toBe(103)
            expect(info.headers.link).toBe('</dark.css>; rel=preload; as=style')
            earlyHintReceived = true
          } catch (err) {
            server.close()
            reject(err)
          }
        })

        req.on('error', (err) => {
          server.close()
          reject(err)
        })
        req.end()
      })
    })
  })
})

describe('HTTP/2 Early Hints Middleware', () => {
  it('should send a 103 early hints response over HTTP/2', async () => {
    const app = new Hono()
    app.use(
      '*',
      earlyHints({
        link: '</style.css>; rel=preload; as=style',
      })
    )
    app.get('/', (c) => c.text('Hello HTTP2 Early Hints'))

    const server = http2.createServer(getRequestListener(app.fetch))

    await new Promise<void>((resolve, reject) => {
      server.listen(0, () => {
        const address = server.address() as AddressInfo
        const port = address.port

        const client = http2.connect(`http://localhost:${port}`)
        const req = client.request({ ':path': '/' })

        let earlyHintReceived = false
        req.on('headers', (headers) => {
          try {
            if (headers[':status'] === 103) {
              expect(headers.link).toBe('</style.css>; rel=preload; as=style')
              earlyHintReceived = true
            }
          } catch (err) {
            client.close()
            server.close()
            reject(err)
          }
        })

        let finalResponseReceived = false
        req.on('response', (headers) => {
          try {
            expect(headers[':status']).toBe(200)
            finalResponseReceived = true
          } catch (err) {
            client.close()
            server.close()
            reject(err)
          }
        })

        let body = ''
        req.on('data', (chunk) => (body += chunk))

        req.on('end', () => {
          try {
            expect(earlyHintReceived).toBe(true)
            expect(finalResponseReceived).toBe(true)
            expect(body).toBe('Hello HTTP2 Early Hints')
            client.close()
            server.close((err) => (err ? reject(err) : resolve()))
          } catch (err) {
            client.close()
            server.close()
            reject(err)
          }
        })

        req.on('error', (err) => {
          client.close()
          server.close()
          reject(err)
        })
      })
    })
  })
})

describe('Early Hints Middleware Fetch Metadata Filtering', () => {
  const createContext = (mode?: string, dest?: string) => {
    const writeEarlyHints = vi.fn()
    const context = {
      req: {
        header: (name: string) => {
          if (name === 'Sec-Fetch-Mode') {
            return mode
          }
          if (name === 'Sec-Fetch-Dest') {
            return dest
          }
        },
      },
      env: {
        outgoing: {
          writeEarlyHints,
          headersSent: false,
        },
      },
    } as unknown as Context

    return { context, writeEarlyHints }
  }

  it.each([
    ['both headers are missing', undefined, undefined],
    ['both headers match', 'navigate', 'document'],
    ['only the mode header matches', 'navigate', undefined],
    ['only the destination header matches', undefined, 'document'],
  ])('should send hints when %s', async (_description, mode, dest) => {
    const { context, writeEarlyHints } = createContext(mode, dest)
    const next = vi.fn().mockResolvedValue(undefined)
    const middleware = earlyHints({
      link: '</style.css>; rel=preload; as=style',
    })

    await middleware(context, next)

    expect(writeEarlyHints).toHaveBeenCalledWith({
      link: '</style.css>; rel=preload; as=style',
    })
    expect(next).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['the mode is cors', 'cors', undefined],
    ['the destination is empty', undefined, 'empty'],
    ['the destination is an iframe', 'navigate', 'iframe'],
    ['the mode is no-cors', 'no-cors', 'document'],
  ])('should skip hints when %s', async (_description, mode, dest) => {
    const { context, writeEarlyHints } = createContext(mode, dest)
    const next = vi.fn().mockResolvedValue(undefined)
    const middleware = earlyHints({
      link: '</style.css>; rel=preload; as=style',
    })

    await middleware(context, next)

    expect(writeEarlyHints).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledTimes(1)
  })
})

describe('Early Hints Middleware Unit & Edge Cases', () => {
  it('should preserve the application Env type', () => {
    type TestEnv = {
      Bindings: {
        theme: string
      }
      Variables: {
        userId: string
      }
    }

    const middleware = earlyHints<TestEnv>({
      link: (c) => {
        expectTypeOf(c.env.theme).toEqualTypeOf<string>()
        expectTypeOf(c.get('userId')).toEqualTypeOf<string>()
        return undefined
      },
    })

    expectTypeOf(middleware).toEqualTypeOf<MiddlewareHandler<TestEnv>>()
  })

  it('should warn once per middleware instance when writeEarlyHints is unavailable', async () => {
    const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const mockCtx = {
      req: {
        header: () => undefined,
      },
      env: {
        outgoing: {
          headersSent: false,
        },
      },
    } as unknown as Context

    const nextFn = vi.fn().mockResolvedValue(undefined)

    const mw1 = earlyHints({ link: '/style.css' })
    await mw1(mockCtx, nextFn)
    await mw1(mockCtx, nextFn)

    expect(consoleSpy).toHaveBeenCalledTimes(1)
    expect(consoleSpy).toHaveBeenCalledWith(
      'Early Hints Middleware is not supported because writeEarlyHints is not defined.'
    )
    expect(nextFn).toHaveBeenCalledTimes(2)

    const mw2 = earlyHints({ link: '/style.css' })
    await mw2(mockCtx, nextFn)

    expect(consoleSpy).toHaveBeenCalledTimes(2)
    expect(nextFn).toHaveBeenCalledTimes(3)

    consoleSpy.mockRestore()
  })

  it('should no-op safely when headersSent is true', async () => {
    const writeEarlyHintsMock = vi.fn()
    const mockCtx = {
      req: {
        header: () => undefined,
      },
      env: {
        outgoing: {
          writeEarlyHints: writeEarlyHintsMock,
          headersSent: true,
        },
      },
    } as unknown as Context

    const nextFn = vi.fn().mockResolvedValue(undefined)
    const mw = earlyHints({ link: '/style.css' })

    await mw(mockCtx, nextFn)

    expect(writeEarlyHintsMock).not.toHaveBeenCalled()
    expect(nextFn).toHaveBeenCalledTimes(1)
  })

  it('should skip sending hints when dynamic link function returns undefined or empty array', async () => {
    const writeEarlyHintsMock = vi.fn()
    const mockCtx = {
      req: {
        header: () => undefined,
      },
      env: {
        outgoing: {
          writeEarlyHints: writeEarlyHintsMock,
          headersSent: false,
        },
      },
    } as unknown as Context

    const nextFn = vi.fn().mockResolvedValue(undefined)

    // Undefined return
    const mwUndefined = earlyHints({ link: () => undefined })
    await mwUndefined(mockCtx, nextFn)

    expect(writeEarlyHintsMock).not.toHaveBeenCalled()
    expect(nextFn).toHaveBeenCalledTimes(1)

    // Empty array return
    const mwEmptyArray = earlyHints({ link: () => [] })
    await mwEmptyArray(mockCtx, nextFn)

    expect(writeEarlyHintsMock).not.toHaveBeenCalled()
    expect(nextFn).toHaveBeenCalledTimes(2)
  })
})
