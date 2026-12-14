import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import fs from 'node:fs'
import { request as requestHTTP } from 'node:http'
import type { IncomingMessage } from 'node:http'
import {
  connect as connectHTTP2,
  constants as h2constants,
  createSecureServer as createHTTP2Server,
} from 'node:http2'
import type { ClientHttp2Session } from 'node:http2'
import { request as requestHTTPS, createServer as createHTTPSServer } from 'node:https'
import { connect as connectNet } from 'node:net'
import type { AddressInfo } from 'node:net'
import { serve } from '../src/server'
import type { ServerType } from '../src/types'
import { app } from './app'

const nodeVersionV20OrLater = parseInt(process.version.slice(1).split('.')[0]) >= 20

const createBodyLimitApp = () => {
  const app = new Hono()

  app.post(
    '/',
    bodyLimit({
      maxSize: 1024 * 1024,
      onError: (c) => c.text('Payload exceeded', 413),
    }),
    (c) => c.text('ok')
  )

  return app
}

describe('autoCleanupIncoming: true (default)', () => {
  let address: AddressInfo
  let server: ServerType
  let reqPromise: Promise<void>
  let reqClose: () => void
  let resPromise: Promise<void>
  let resClose: () => void

  const runner = (
    request: typeof requestHTTP | typeof requestHTTPS,
    expectEmptyBody: boolean = false
  ) => {
    it('Should return 200 response - GET /', async () => {
      let responseBody = ''
      const req = request(
        {
          hostname: address.address,
          port: address.port,
          method: 'GET',
          path: '/',
          rejectUnauthorized: false,
        },
        (res) => {
          res.on('data', (chunk) => {
            responseBody += chunk.toString()
          })
          res.on('close', resClose)
        }
      )

      req.on('close', reqClose)
      req.end()

      await Promise.all([reqPromise, resPromise])
      expect(responseBody).toBe('Hello! Node!')
    })

    it('Should return 200 response - POST /posts', async () => {
      let responseBody = ''

      const req = request(
        {
          hostname: address.address,
          port: address.port,
          method: 'POST',
          path: '/posts',
          rejectUnauthorized: false,
        },
        (res) => {
          res.on('data', (chunk) => {
            responseBody += chunk.toString()
          })
          res.on('close', resClose)
        }
      )

      req.on('close', reqClose)

      req.write('')
      // no explicit end

      await Promise.all([reqPromise, resPromise])
      expect(responseBody).toBe('')
    })

    it('Should return 200 response - POST /body-consumed', async () => {
      let responseBody = ''

      const req = request(
        {
          hostname: address.address,
          port: address.port,
          method: 'POST',
          path: '/body-consumed',
          rejectUnauthorized: false,
        },
        (res) => {
          res.on('data', (chunk) => {
            responseBody += chunk.toString()
          })
          res.on('close', resClose)
        }
      )

      req.on('close', reqClose)

      req.write('Hello!')
      req.end() // this is normal request.

      await Promise.all([reqPromise, resPromise])
      expect(responseBody).toBe('Body length: 6')
    })

    it('Should return 200 response - POST /no-body-consumed', async () => {
      let responseBody = ''

      const req = request(
        {
          hostname: address.address,
          port: address.port,
          method: 'POST',
          path: '/no-body-consumed',
          rejectUnauthorized: false,
        },
        (res) => {
          res.on('data', (chunk) => {
            responseBody += chunk.toString()
          })
          res.on('close', resClose)
        }
      )

      req.on('close', reqClose)

      req.write(Buffer.alloc(10))
      // no explicit end

      await Promise.all([reqPromise, resPromise])
      expect(responseBody).toBe('No body consumed')
    })

    it('Should return 200 response - POST /body-cancelled', async () => {
      let responseBody = ''

      const req = request(
        {
          hostname: address.address,
          port: address.port,
          method: 'POST',
          path: '/body-cancelled',
          rejectUnauthorized: false,
        },
        (res) => {
          res.on('data', (chunk) => {
            responseBody += chunk.toString()
          })
          res.on('close', resClose)
        }
      )

      req.on('close', reqClose)

      req.write(Buffer.alloc(10))
      // no explicit end

      await Promise.all([reqPromise, resPromise])
      expect(responseBody).toBe('Body cancelled')
    })

    if (!nodeVersionV20OrLater) {
      it.skip('Skipped - Automatic cleanup with partially consumed pattern is not supported in v18. Skip test.', () => {})
      return
    }

    it('Should return 200 response - POST /partially-consumed', async () => {
      let responseBody = ''

      const req = request(
        {
          hostname: address.address,
          port: address.port,
          method: 'POST',
          path: '/partially-consumed',
          rejectUnauthorized: false,
        },
        (res) => {
          res.on('data', (chunk) => {
            responseBody += chunk.toString()
          })
          res.on('close', resClose)
        }
      )

      req.on('close', reqClose)
      req.on('error', () => {})

      req.write(Buffer.alloc(1024 * 1024 * 10))
      // no explicit end

      await Promise.all([reqPromise, resPromise])
      expect(responseBody).toBe(expectEmptyBody ? '' : 'Partially consumed')
    })

    it('Should return 200 response - POST /partially-consumed-and-cancelled', async () => {
      let responseBody = ''

      const req = request(
        {
          hostname: address.address,
          port: address.port,
          method: 'POST',
          path: '/partially-consumed-and-cancelled',
          rejectUnauthorized: false,
        },
        (res) => {
          res.on('data', (chunk) => {
            responseBody += chunk.toString()
          })
          res.on('close', resClose)
        }
      )

      req.on('close', reqClose)
      req.on('error', () => {})

      req.write(Buffer.alloc(1024 * 1024 * 10))
      // no explicit end

      await Promise.all([reqPromise, resPromise])
      expect(responseBody).toBe(expectEmptyBody ? '' : 'Partially consumed and cancelled')
    })

    // Skip on Windows because the client-side ECONNRESET timing for early HTTPS 413
    // responses is not stable across environments, even when the server response is valid.
    ;(process.platform === 'win32' ? it.skip : it)(
      'Should return 413 response without ECONNRESET - POST /early-413',
      async () => {
        let responseBody = ''
        let responseStatus = 0
        let requestError: Error | null = null
        let sendTimer: ReturnType<typeof setTimeout> | undefined

        const cleanupSendTimer = () => {
          if (sendTimer) {
            clearTimeout(sendTimer)
            sendTimer = undefined
          }
        }

        const req = request(
          {
            hostname: address.address,
            port: address.port,
            method: 'POST',
            path: '/early-413',
            rejectUnauthorized: false,
          },
          (res) => {
            responseStatus = res.statusCode ?? 0
            res.on('data', (chunk) => {
              responseBody += chunk.toString()
            })
            res.on('close', () => {
              // For HTTP2, statusCode is set asynchronously via 'response' event
              if (!responseStatus) {
                responseStatus = res.statusCode ?? 0
              }
              resClose()
            })
          }
        )

        req.on('close', reqClose)
        req.on('error', (err) => {
          cleanupSendTimer()
          requestError = err
        })

        // Send large body slowly to simulate real network upload
        const chunkSize = 64 * 1024
        const totalSize = 1024 * 1024
        let offset = 0
        const sendChunk = () => {
          if (offset >= totalSize) {
            return
          }
          req.write(Buffer.alloc(Math.min(chunkSize, totalSize - offset)))
          offset += chunkSize
          sendTimer = setTimeout(sendChunk, 5)
        }
        sendChunk()

        await Promise.all([reqPromise, resPromise])
        cleanupSendTimer()
        expect(responseStatus).toBe(413)
        if (!expectEmptyBody) {
          expect(responseBody).toBe('Payload Too Large')
        }
        if ('rstCode' in req) {
          expect(req.rstCode).toBe(h2constants.NGHTTP2_NO_ERROR)
        }
        // Should not get ECONNRESET before receiving the response
        if (requestError) {
          expect((requestError as NodeJS.ErrnoException).code).not.toBe('ECONNRESET')
        }
      }
    )
  }

  beforeEach(() => {
    reqPromise = new Promise((resolve) => {
      reqClose = resolve
    })
    resPromise = new Promise((resolve) => {
      resClose = resolve
    })
  })

  describe('http', () => {
    beforeAll(async () => {
      address = await new Promise((resolve) => {
        server = serve(
          {
            hostname: '127.0.0.1',
            fetch: app.fetch,
            port: 0,
          },
          (address) => {
            resolve(address)
          }
        )
      })
    })

    afterAll(() => {
      server.close()
    })

    runner(requestHTTP)
  })

  describe('https', () => {
    beforeAll(async () => {
      address = await new Promise((resolve) => {
        server = serve(
          {
            hostname: '127.0.0.1',
            fetch: app.fetch,
            port: 0,
            createServer: createHTTPSServer,
            serverOptions: {
              key: fs.readFileSync('test/fixtures/keys/agent1-key.pem'),
              cert: fs.readFileSync('test/fixtures/keys/agent1-cert.pem'),
            },
          },
          (address) => {
            resolve(address)
          }
        )
      })
    })

    afterAll(() => {
      server.close()
    })

    runner(requestHTTPS)
  })

  describe('http2', () => {
    let client: ClientHttp2Session
    beforeAll(async () => {
      address = await new Promise((resolve) => {
        server = serve(
          {
            hostname: '127.0.0.1',
            fetch: app.fetch,
            port: 0,
            createServer: createHTTP2Server,
            serverOptions: {
              key: fs.readFileSync('test/fixtures/keys/agent1-key.pem'),
              cert: fs.readFileSync('test/fixtures/keys/agent1-cert.pem'),
            },
          },
          (address) => {
            resolve(address)
          }
        )
      })
      client = connectHTTP2(`https://${address.address}:${address.port}`, {
        rejectUnauthorized: false,
      })
    })

    afterAll(() => {
      server.close()
    })

    // Reconnect HTTP2 client before each test to avoid session-level
    // flow control window exhaustion from previous tests
    beforeEach(() => {
      return new Promise<void>((resolve) => {
        if (!client.closed && !client.destroyed) {
          client.close(() => {
            client = connectHTTP2(`https://${address.address}:${address.port}`, {
              rejectUnauthorized: false,
            })
            client.once('connect', () => resolve())
          })
        } else {
          client = connectHTTP2(`https://${address.address}:${address.port}`, {
            rejectUnauthorized: false,
          })
          client.once('connect', () => resolve())
        }
      })
    })

    runner(
      ((
        {
          method,
          path,
        }: {
          hostname: string
          port: number
          method: string
          path: string
        },
        callback: (req: IncomingMessage) => void
      ) => {
        const req = client.request({
          ':method': method,
          ':path': path,
        })

        req.on('response', (headers) => {
          ;(req as unknown as { statusCode: number | undefined }).statusCode = headers[':status']
        })
        callback(req as unknown as IncomingMessage)
        return req
      }) as unknown as typeof requestHTTP,
      true
    )
  })
})

describe('lingering close for early 413 responses', () => {
  let address: AddressInfo
  let server: ServerType

  beforeAll(async () => {
    const bodyLimitApp = createBodyLimitApp()
    address = await new Promise((resolve) => {
      server = serve(
        {
          hostname: '127.0.0.1',
          fetch: bodyLimitApp.fetch,
          port: 0,
        },
        (address) => {
          resolve(address)
        }
      )
    })
  })

  afterAll(() => {
    server.close()
  })

  it('Should keep HTTP/1 connection graceful after body-limit sends 413', async () => {
    const total = 50 * 1024 * 1024 + 1

    await new Promise<void>((resolve, reject) => {
      const socket = connectNet(address.port, address.address)
      let response = ''
      let saw413 = false
      let settled = false
      let writeTimer: ReturnType<typeof setInterval> | undefined
      let writesAfterResponse = 0
      let firstWriteAfterResponseSucceeded = false

      const finish = (error?: Error) => {
        if (settled) {
          return
        }
        settled = true
        if (writeTimer) {
          clearInterval(writeTimer)
        }
        socket.removeAllListeners()
        socket.destroy()
        if (error) {
          reject(error)
        } else {
          resolve()
        }
      }

      socket.on('connect', () => {
        socket.write(
          'POST / HTTP/1.1\r\n' +
            'Host: localhost\r\n' +
            `Content-Length: ${total}\r\n` +
            'Content-Type: text/plain\r\n' +
            '\r\n'
        )
        socket.write(Buffer.alloc(64 * 1024))
        writeTimer = setInterval(() => {
          if (socket.destroyed) {
            return
          }
          socket.write(Buffer.alloc(64 * 1024), (error) => {
            if (error) {
              finish(error)
              return
            }
            if (saw413) {
              writesAfterResponse += 1
              firstWriteAfterResponseSucceeded = true
              if (writesAfterResponse >= 4) {
                if (writeTimer) {
                  clearInterval(writeTimer)
                }
                socket.end()
              }
            }
          })
        }, 20)
      })

      socket.on('data', (chunk) => {
        response += chunk.toString()
        if (!saw413 && response.includes('413 Payload Too Large')) {
          saw413 = true
        }
      })

      socket.on('error', (error) => {
        finish(error)
      })

      socket.on('close', (hadError) => {
        if (hadError) {
          return
        }
        if (!saw413) {
          finish(new Error(`Expected 413 response, got: ${response}`))
          return
        }
        if (!firstWriteAfterResponseSucceeded) {
          finish(new Error('Expected at least one successful write after the 413 response.'))
          return
        }
        finish()
      })
    })
  })
})

describe('lingering close for early responses (large uploads and drain bounds)', () => {
  let address: AddressInfo
  let server: ServerType

  const MB = 1024 * 1024
  const CHUNK_SIZE = 64 * 1024
  const CHUNK_BUF = Buffer.alloc(CHUNK_SIZE, 0x61)

  const createEarlyResponseApp = () => {
    const earlyApp = new Hono()

    earlyApp.post(
      '/',
      bodyLimit({
        maxSize: 1024 * 1024,
        onError: (c) => c.text('Payload exceeded', 413),
      }),
      (c) => c.text('ok')
    )

    earlyApp.post('/early-401-sync', (c) => c.text('Unauthorized', 401))

    earlyApp.post('/early-401-async', async (c) => {
      await new Promise((resolve) => setTimeout(resolve, 10))
      return c.text('Unauthorized', 401)
    })

    return earlyApp
  }

  const isCompleteHttpResponse = (raw: string): boolean => {
    const headerEnd = raw.indexOf('\r\n\r\n')
    if (headerEnd === -1) {
      return false
    }
    const headers = raw.slice(0, headerEnd).toLowerCase()
    const body = raw.slice(headerEnd + 4)
    if (headers.includes('transfer-encoding: chunked')) {
      return body.includes('\r\n0\r\n\r\n') || body.startsWith('0\r\n\r\n')
    }
    const clMatch = headers.match(/content-length:\s*(\d+)/)
    if (clMatch) {
      return Buffer.byteLength(body) >= parseInt(clMatch[1], 10)
    }
    return false
  }

  const uploadWithPausedRead = (options: {
    path: string
    totalBytes: number
    chunked: boolean
    delayMs?: number
  }): Promise<{ response: string; bytesAcked: number }> => {
    const { path: reqPath, totalBytes, chunked, delayMs = 0 } = options

    return new Promise((resolve, reject) => {
      const socket = connectNet(address.port, address.address)
      socket.pause()

      let response = ''
      let bytesAcked = 0
      let uploadComplete = false
      let settled = false
      let sendTimer: ReturnType<typeof setTimeout> | undefined

      const finish = (error?: Error) => {
        if (settled) {
          return
        }
        settled = true
        if (sendTimer) {
          clearTimeout(sendTimer)
        }
        socket.removeAllListeners()
        socket.destroy()
        if (error) {
          reject(error)
        } else {
          resolve({ response, bytesAcked })
        }
      }

      const beginReadingResponse = () => {
        if (uploadComplete || settled) {
          return
        }
        uploadComplete = true
        socket.resume()
      }

      socket.on('connect', () => {
        socket.pause()
        const headerLines = [
          `POST ${reqPath} HTTP/1.1`,
          'Host: localhost',
          'Content-Type: application/octet-stream',
          chunked ? 'Transfer-Encoding: chunked' : `Content-Length: ${totalBytes}`,
        ]
        const headerBuf = Buffer.from(headerLines.join('\r\n') + '\r\n\r\n')

        let remaining = totalBytes
        let trailerSent = false

        const sendNext = () => {
          if (settled || uploadComplete || socket.destroyed) {
            return
          }
          while (remaining > 0) {
            const size = Math.min(CHUNK_SIZE, remaining)
            const slice = size === CHUNK_SIZE ? CHUNK_BUF : CHUNK_BUF.subarray(0, size)
            const wireBuf = chunked
              ? Buffer.concat([Buffer.from(`${size.toString(16)}\r\n`), slice, Buffer.from('\r\n')])
              : slice
            remaining -= size

            const ok = socket.write(wireBuf, (err) => {
              if (err) {
                finish(err)
                return
              }
              bytesAcked += size
            })

            if (delayMs > 0 && remaining > 0) {
              if (ok) {
                sendTimer = setTimeout(sendNext, delayMs)
              } else {
                socket.once('drain', () => {
                  sendTimer = setTimeout(sendNext, delayMs)
                })
              }
              return
            }

            if (!ok) {
              socket.once('drain', sendNext)
              return
            }
          }

          if (chunked && !trailerSent) {
            trailerSent = true
            socket.write('0\r\n\r\n', (err) => {
              if (err) {
                finish(err)
                return
              }
              beginReadingResponse()
            })
            return
          }

          if (!chunked) {
            socket.write(Buffer.alloc(0), (err) => {
              if (err) {
                finish(err)
                return
              }
              beginReadingResponse()
            })
          }
        }

        const headerOk = socket.write(headerBuf, (err) => {
          if (err) {
            finish(err)
          }
        })
        if (headerOk) {
          sendNext()
        } else {
          socket.once('drain', sendNext)
        }
      })

      socket.on('data', (chunk) => {
        response += chunk.toString()
        if (isCompleteHttpResponse(response)) {
          finish()
        }
      })

      socket.on('end', () => {
        finish()
      })

      socket.on('error', (err) => {
        finish(err)
      })

      socket.on('close', (hadError) => {
        if (!hadError) {
          finish()
        }
      })
    })
  }

  beforeAll(async () => {
    const earlyApp = createEarlyResponseApp()
    address = await new Promise((resolve) => {
      server = serve(
        {
          hostname: '127.0.0.1',
          fetch: earlyApp.fetch,
          port: 0,
        },
        (address) => {
          resolve(address)
        }
      )
    })
  })

  afterAll(() => {
    server.close()
  })

  it('Should allow paused client to finish 13MB Content-Length upload and read 413', async () => {
    const totalBytes = 13 * MB
    const { response, bytesAcked } = await uploadWithPausedRead({
      path: '/',
      totalBytes,
      chunked: false,
    })

    expect(bytesAcked).toBe(totalBytes)
    expect(response).toContain('HTTP/1.1 413 Payload Too Large')
    expect(response).toContain('Payload exceeded')
  }, 15000)

  it('Should allow paused client to finish 13MB chunked upload and read 413', async () => {
    const totalBytes = 13 * MB
    const { response, bytesAcked } = await uploadWithPausedRead({
      path: '/',
      totalBytes,
      chunked: true,
    })

    expect(bytesAcked).toBe(totalBytes)
    expect(response).toContain('HTTP/1.1 413 Payload Too Large')
    expect(response).toContain('Payload exceeded')
  }, 15000)

  it('Should allow paused client with slow progressing upload (>500ms) to read sync early 401', async () => {
    // 3 MiB at 64 KiB / 30 ms (~2 MiB/s, ~1.5 s total)
    const totalBytes = 3 * MB
    const { response, bytesAcked } = await uploadWithPausedRead({
      path: '/early-401-sync',
      totalBytes,
      chunked: false,
      delayMs: 30,
    })

    expect(bytesAcked).toBe(totalBytes)
    expect(response).toContain('HTTP/1.1 401 Unauthorized')
    expect(response).toContain('Unauthorized')
  }, 15000)

  it('Should allow paused client with slow progressing upload (>500ms) to read async early 401', async () => {
    // 3 MiB at 64 KiB / 30 ms (~2 MiB/s, ~1.5 s total)
    const totalBytes = 3 * MB
    const { response, bytesAcked } = await uploadWithPausedRead({
      path: '/early-401-async',
      totalBytes,
      chunked: false,
      delayMs: 30,
    })

    expect(bytesAcked).toBe(totalBytes)
    expect(response).toContain('HTTP/1.1 401 Unauthorized')
    expect(response).toContain('Unauthorized')
  }, 15000)

  it('Should close socket on idle timeout when client stalls after sending one chunk', async () => {
    const startTime = Date.now()

    const { response, elapsedMs } = await new Promise<{ response: string; elapsedMs: number }>(
      (resolve, reject) => {
        const socket = connectNet(address.port, address.address)
        let response = ''
        let settled = false

        const finish = (error?: Error) => {
          if (settled) {
            return
          }
          settled = true
          socket.removeAllListeners()
          socket.destroy()
          if (error) {
            reject(error)
          } else {
            resolve({ response, elapsedMs: Date.now() - startTime })
          }
        }

        socket.on('connect', () => {
          socket.write(
            'POST /early-401-sync HTTP/1.1\r\n' +
              'Host: localhost\r\n' +
              `Content-Length: ${10 * MB}\r\n` +
              'Content-Type: application/octet-stream\r\n' +
              '\r\n'
          )
          // Send one chunk and intentionally stall without sending the rest
          socket.write(CHUNK_BUF)
        })

        socket.on('data', (chunk) => {
          response += chunk.toString()
        })

        socket.on('end', () => {
          finish()
        })

        socket.on('close', () => {
          finish()
        })

        socket.on('error', () => {
          // Server closing an incomplete request may trigger ECONNRESET; still resolve to check bounds
          finish()
        })
      }
    )

    expect(response).toContain('HTTP/1.1 401 Unauthorized')
    expect(elapsedMs).toBeGreaterThanOrEqual(400)
    expect(elapsedMs).toBeLessThan(2500)
  }, 15000)

  it('Should force-close socket when drained bytes exceed MAX_DRAIN_BYTES (64 MiB)', async () => {
    // 96 MiB paced at ~50 MiB/s (1 MiB every 20ms) crosses MAX_DRAIN_BYTES (64 MiB) around 1.3s
    const totalBytes = 96 * MB

    const result = await new Promise<{
      bytesAcked: number
      errorCode: string | undefined
      closedEarly: boolean
    }>((resolve) => {
      const socket = connectNet(address.port, address.address)
      socket.pause()

      let bytesAcked = 0
      let errorCode: string | undefined
      let settled = false
      let startTimer: ReturnType<typeof setTimeout> | undefined

      const finish = (closedEarly: boolean) => {
        if (settled) {
          return
        }
        settled = true
        if (startTimer) {
          clearTimeout(startTimer)
        }
        socket.removeAllListeners()
        socket.destroy()
        resolve({ bytesAcked, errorCode, closedEarly })
      }

      socket.on('connect', () => {
        socket.pause()
        socket.write(
          'POST /early-401-sync HTTP/1.1\r\n' +
            'Host: localhost\r\n' +
            `Content-Length: ${totalBytes}\r\n` +
            'Content-Type: application/octet-stream\r\n' +
            '\r\n'
        )

        let remaining = totalBytes
        let burst = 0
        const sendNext = () => {
          if (settled || socket.destroyed) {
            return
          }
          while (remaining > 0 && burst < 16) {
            const size = Math.min(CHUNK_SIZE, remaining)
            const slice = size === CHUNK_SIZE ? CHUNK_BUF : CHUNK_BUF.subarray(0, size)
            remaining -= size
            burst += 1
            const ok = socket.write(slice, (err) => {
              if (err) {
                errorCode = (err as NodeJS.ErrnoException).code
                finish(true)
                return
              }
              bytesAcked += size
            })
            if (!ok) {
              if (burst >= 16 && remaining > 0) {
                burst = 0
                socket.once('drain', () => {
                  startTimer = setTimeout(sendNext, 20)
                })
              } else {
                socket.once('drain', sendNext)
              }
              return
            }
          }
          if (remaining > 0) {
            burst = 0
            startTimer = setTimeout(sendNext, 20)
            return
          }
          socket.write(Buffer.alloc(0), () => {
            finish(false)
          })
        }

        // Send initial chunk and wait briefly so the server sends the early response
        // and enters drainIncoming before the bulk stream exceeds MAX_DRAIN_BYTES.
        remaining -= CHUNK_SIZE
        socket.write(CHUNK_BUF, (err) => {
          if (err) {
            errorCode = (err as NodeJS.ErrnoException).code
            finish(true)
            return
          }
          bytesAcked += CHUNK_SIZE
        })
        startTimer = setTimeout(sendNext, 20)
      })

      socket.on('error', (err) => {
        errorCode = (err as NodeJS.ErrnoException).code
        finish(true)
      })

      socket.on('close', () => {
        finish(bytesAcked < totalBytes)
      })
    })

    expect(result).toMatchObject({ closedEarly: true })
    expect(result.errorCode).not.toBe('ENETUNREACH')
    expect(result.bytesAcked).toBeGreaterThanOrEqual(64 * MB)
    expect(result.bytesAcked).toBeLessThan(totalBytes)
  }, 15000)
})

describe('autoCleanupIncoming: false', () => {
  let address: AddressInfo
  let server: ServerType
  let reqPromise: Promise<void>
  let reqClose: () => void
  let resPromise: Promise<void>
  let resClose: () => void

  const runner = (request: typeof requestHTTP | typeof requestHTTPS) => {
    it('Should return 200 response - GET /', async () => {
      let responseBody = ''
      const req = request(
        {
          hostname: address.address,
          port: address.port,
          method: 'GET',
          path: '/',
          rejectUnauthorized: false,
        },
        (res) => {
          res.on('data', (chunk) => {
            responseBody += chunk.toString()
          })
          res.on('close', resClose)
        }
      )

      req.on('close', reqClose)
      req.end()

      await Promise.all([reqPromise, resPromise])
      expect(responseBody).toBe('Hello! Node!')
    })

    it('Should return 200 response - POST /body-consumed', async () => {
      let responseBody = ''

      const req = request(
        {
          hostname: address.address,
          port: address.port,
          method: 'POST',
          path: '/body-consumed',
          rejectUnauthorized: false,
        },
        (res) => {
          res.on('data', (chunk) => {
            responseBody += chunk.toString()
          })
          res.on('close', resClose)
        }
      )

      req.on('close', reqClose)

      req.write('Hello!')
      req.end() // this is normal request.

      await Promise.all([reqPromise, resPromise])
      expect(responseBody).toBe('Body length: 6')
    })

    if (!nodeVersionV20OrLater) {
      it.skip('Skipped - The following features are also functional in v18, but the expected test results are different, so the tests are not run in v18', () => {})
      return
    }

    it('Should return 200 response - POST /no-body-consumed', async () => {
      let responseBody = ''

      const req = request(
        {
          hostname: address.address,
          port: address.port,
          method: 'POST',
          path: '/no-body-consumed',
          rejectUnauthorized: false,
        },
        (res) => {
          res.on('data', (chunk) => {
            responseBody += chunk.toString()
          })
          res.on('close', resClose)
        }
      )

      req.on('close', reqClose)

      req.write(Buffer.alloc(10))
      // no explicit end

      const result = await Promise.any([
        Promise.all([reqPromise, resPromise]),
        new Promise((resolve) => setTimeout(() => resolve('timeout'), 100)),
      ])
      expect(result).toBe('timeout')
      expect(responseBody).toBe('No body consumed')
    })
  }

  beforeEach(() => {
    reqPromise = new Promise((resolve) => {
      reqClose = resolve
    })
    resPromise = new Promise((resolve) => {
      resClose = resolve
    })
  })

  describe('http', () => {
    beforeAll(async () => {
      address = await new Promise((resolve) => {
        server = serve(
          {
            hostname: '127.0.0.1',
            fetch: app.fetch,
            port: 0,
            autoCleanupIncoming: false,
          },
          (address) => {
            resolve(address)
          }
        )
      })
    })

    afterAll(() => {
      server.close()
    })

    runner(requestHTTP)
  })

  describe('https', () => {
    beforeAll(async () => {
      address = await new Promise((resolve) => {
        server = serve(
          {
            hostname: '127.0.0.1',
            fetch: app.fetch,
            port: 0,
            autoCleanupIncoming: false,
            createServer: createHTTPSServer,
            serverOptions: {
              key: fs.readFileSync('test/fixtures/keys/agent1-key.pem'),
              cert: fs.readFileSync('test/fixtures/keys/agent1-cert.pem'),
            },
          },
          (address) => {
            resolve(address)
          }
        )
      })
    })

    afterAll(() => {
      server.close()
    })

    runner(requestHTTPS)
  })

  describe('http2', () => {
    let client: ClientHttp2Session
    beforeAll(async () => {
      address = await new Promise((resolve) => {
        server = serve(
          {
            hostname: '127.0.0.1',
            fetch: app.fetch,
            port: 0,
            autoCleanupIncoming: false,
            createServer: createHTTP2Server,
            serverOptions: {
              key: fs.readFileSync('test/fixtures/keys/agent1-key.pem'),
              cert: fs.readFileSync('test/fixtures/keys/agent1-cert.pem'),
            },
          },
          (address) => {
            resolve(address)
          }
        )
      })
      client = connectHTTP2(`https://${address.address}:${address.port}`, {
        rejectUnauthorized: false,
      })
    })

    afterAll(() => {
      server.close()
    })

    runner(((
      {
        method,
        path,
      }: {
        hostname: string
        port: number
        method: string
        path: string
      },
      callback: (req: IncomingMessage) => void
    ) => {
      const req = client.request({
        ':method': method,
        ':path': path,
      })

      callback(req as unknown as IncomingMessage)
      return req
    }) as unknown as typeof requestHTTP)
  })
})
