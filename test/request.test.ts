import { IncomingMessage } from 'node:http'
import type { ServerHttp2Stream } from 'node:http2'
import { Http2ServerRequest } from 'node:http2'
import { Socket } from 'node:net'
import { Duplex } from 'node:stream'
import {
  newRequest,
  Request as LightweightRequest,
  GlobalRequest,
  getAbortController,
  abortControllerKey,
  RequestError,
} from '../src/request'

Object.defineProperty(global, 'Request', {
  value: LightweightRequest,
})

describe('Request', () => {
  describe('newRequest', () => {
    it('Compatibility with standard Request object', async () => {
      const req = newRequest({
        method: 'GET',
        url: '/',
        headers: {
          host: 'localhost',
        },
        rawHeaders: ['host', 'localhost'],
      } as IncomingMessage)

      expect(req).toBeInstanceOf(global.Request)
      expect(req.method).toBe('GET')
      expect(req.url).toBe('http://localhost/')
      expect(req.headers.get('host')).toBe('localhost')
      expect(req.keepalive).toBe(false)
    })

    it('Should not generate GlobalRequest when accessing method, url or headers', async () => {
      const req = newRequest({
        method: 'GET',
        url: '/',
        headers: {
          host: 'localhost',
        },
        rawHeaders: ['host', 'localhost'],
      } as IncomingMessage)

      // keep lightweight request even if accessing method, url or headers
      expect(req.method).toBe('GET')
      expect(req.url).toBe('http://localhost/')
      expect(req.headers.get('host')).toBe('localhost')
      expect(req[abortControllerKey]).toBeUndefined()

      // generate GlobalRequest
      expect(req.keepalive).toBe(false)
      expect(req[abortControllerKey]).toBeDefined()
    })

    it('Should resolve double dots in URL', async () => {
      const req = newRequest({
        headers: {
          host: 'localhost',
        },
        url: '/static/../foo.txt',
      } as IncomingMessage)
      expect(req).toBeInstanceOf(global.Request)
      expect(req.url).toBe('http://localhost/foo.txt')
    })

    it('Should accept hostname and port in host header', async () => {
      const req = newRequest({
        headers: {
          host: 'localhost:8080',
        },
        url: '/static/../foo.txt',
      } as IncomingMessage)
      expect(req).toBeInstanceOf(global.Request)
      expect(req.url).toBe('http://localhost:8080/foo.txt')
    })

    it('should generate only one `AbortController` per `Request` object created', async () => {
      const req = newRequest({
        headers: {
          host: 'localhost',
        },
        rawHeaders: ['host', 'localhost'],
        url: '/foo.txt',
      } as IncomingMessage)
      const req2 = newRequest({
        headers: {
          host: 'localhost',
        },
        rawHeaders: ['host', 'localhost'],
        url: '/foo.txt',
      } as IncomingMessage)

      const x = req[getAbortController]()
      const y = req[getAbortController]()
      const z = req2[getAbortController]()

      expect(x).toBeInstanceOf(AbortController)
      expect(y).toBeInstanceOf(AbortController)
      expect(z).toBeInstanceOf(AbortController)
      expect(x).toBe(y)
      expect(z).not.toBe(x)
      expect(z).not.toBe(y)
    })

    it('should be able to safely check if an AbortController has been initialized by referencing the abortControllerKey', async () => {
      const req = newRequest({
        headers: {
          host: 'localhost',
        },
        rawHeaders: ['host', 'localhost'],
        url: '/foo.txt',
      } as IncomingMessage)

      expect(req[abortControllerKey]).toBeUndefined() // not initialized, do not initialize internal request object automatically

      expect(req[getAbortController]()).toBeDefined()
      expect(req[abortControllerKey]).toBeDefined() // initialized
    })

    it('Should throw error if host header contains path', async () => {
      expect(() => {
        newRequest({
          headers: {
            host: 'localhost/..',
          },
          url: '/foo.txt',
        } as IncomingMessage)
      }).toThrow(RequestError)
    })

    it('Should throw error if host header is empty', async () => {
      expect(() => {
        newRequest({
          headers: {
            host: '',
          },
          url: '/foo.txt',
        } as IncomingMessage)
      }).toThrow(RequestError)
    })

    it('Should throw error if host header contains query parameter', async () => {
      expect(() => {
        newRequest({
          headers: {
            host: 'localhost?foo=bar',
          },
          url: '/foo.txt',
        } as IncomingMessage)
      }).toThrow(RequestError)
    })

    it.each([
      '/admin\\secret',
      '/public\\..\\admin/secret',
      '/public\\%2e%2e\\admin/secret',
      '/admin\\secret?next=public',
    ])('Should throw error if the request path contains a raw backslash: %s', (url) => {
      expect(() => {
        newRequest({
          headers: {
            host: 'localhost',
          },
          url,
        } as IncomingMessage)
      }).toThrow(RequestError)
    })

    it.each(['http://localhost/admin\\secret', 'https://localhost/public\\..\\admin/secret'])(
      'Should throw error if an absolute request-target contains a raw backslash: %s',
      (url) => {
        expect(() => {
          newRequest({
            headers: {
              host: 'localhost',
            },
            url,
          } as IncomingMessage)
        }).toThrow(RequestError)
      }
    )

    it.each(['/admin%5Csecret', '/public%5c..%5cadmin/secret', '/public?q=\\admin\\secret'])(
      'Should keep encoded backslashes and query backslashes: %s',
      (url) => {
        const req = newRequest({
          headers: {
            host: 'localhost',
          },
          url,
        } as IncomingMessage)
        expect(req.url).toBe(new URL(url, 'http://localhost').href)
      }
    )

    it.each([
      '1\\admin',
      '1/admin',
      '1?admin',
      '1#admin',
      '\xfc/admin',
      '\xc0.\xc0\xcd\xd5/admin/secret?',
    ])(
      'Should throw error for a host header whose parsed hostname has the same length: %s',
      (host) => {
        expect(() => {
          newRequest({
            headers: {
              host,
            },
            url: '/x',
          } as IncomingMessage)
        }).toThrow(RequestError)
      }
    )

    it.each(['LOCALHOST', 'Localhost:3000', '[::1]:3000', 'example.com'])(
      'Should accept a valid host header: %s',
      (host) => {
        const req = newRequest({
          headers: {
            host,
          },
          url: '/x',
        } as IncomingMessage)
        expect(req.url).toBe(new URL('/x', `http://${host}`).href)
      }
    )

    it('Should be created request body from `req.rawBody` if it exists', async () => {
      const rawBody = Buffer.from('foo')
      const socket = new Socket()
      const incomingMessage = new IncomingMessage(socket)
      incomingMessage.method = 'POST'
      incomingMessage.headers = {
        host: 'localhost',
      }
      incomingMessage.url = '/foo.txt'
      ;(incomingMessage as IncomingMessage & { rawBody: Buffer }).rawBody = rawBody
      incomingMessage.push(rawBody)
      incomingMessage.push(null)

      for await (const chunk of incomingMessage) {
        // consume body
        expect(chunk).toBeDefined()
      }

      const req = newRequest(incomingMessage)
      const text = await req.text()
      expect(text).toBe('foo')
    })

    describe('absolute-form for request-target', () => {
      it('should be created from valid absolute URL', async () => {
        const req = newRequest({
          url: 'http://localhost/path/to/file.html',
        } as IncomingMessage)
        expect(req).toBeInstanceOf(GlobalRequest)
        expect(req.url).toBe('http://localhost/path/to/file.html')
      })

      it('should throw error if host header is invalid', async () => {
        expect(() => {
          newRequest({
            url: 'http://',
          } as IncomingMessage)
        }).toThrow(RequestError)
      })

      it('should throw error if absolute-form is specified via HTTP/2', async () => {
        expect(() => {
          newRequest(
            new Http2ServerRequest(
              new Duplex() as ServerHttp2Stream,
              {
                ':scheme': 'http',
                ':authority': 'localhost',
                ':path': 'http://localhost/foo.txt',
              },
              {},
              []
            )
          )
        }).toThrow(RequestError)
      })
    })

    describe('HTTP/2', () => {
      it('should be created from "http" scheme', async () => {
        const req = newRequest(
          new Http2ServerRequest(
            new Duplex() as ServerHttp2Stream,
            {
              ':scheme': 'http',
              ':authority': 'localhost',
              ':path': '/foo.txt',
            },
            {},
            []
          )
        )
        expect(req).toBeInstanceOf(GlobalRequest)
        expect(req.url).toBe('http://localhost/foo.txt')
      })

      it('should be created from "https" scheme', async () => {
        const req = newRequest(
          new Http2ServerRequest(
            new Duplex() as ServerHttp2Stream,
            {
              ':scheme': 'https',
              ':authority': 'localhost',
              ':path': '/foo.txt',
            },
            {},
            []
          )
        )
        expect(req).toBeInstanceOf(GlobalRequest)
        expect(req.url).toBe('https://localhost/foo.txt')
      })

      it('should throw error if scheme is missing', async () => {
        expect(() => {
          newRequest(
            new Http2ServerRequest(
              new Duplex() as ServerHttp2Stream,
              {
                ':authority': 'localhost',
                ':path': '/foo.txt',
              },
              {},
              []
            )
          )
        }).toThrow(RequestError)
      })

      it('should throw error if unsupported scheme is specified', async () => {
        expect(() => {
          newRequest(
            new Http2ServerRequest(
              new Duplex() as ServerHttp2Stream,
              {
                ':scheme': 'ftp',
                ':authority': 'localhost',
                ':path': '/foo.txt',
              },
              {},
              []
            )
          )
        }).toThrow(RequestError)
      })
    })

    it.each([
      '/public/%2e%2e/admin/secret',
      '/public/%2E%2E/admin/secret',
      '/public/.%2e/admin/secret',
      '/public/%2e./admin/secret',
      '/%2e%2e/admin/secret',
      '/foo/%2e/bar',
      '/foo/%2e%2e?q=1',
      'http://localhost/public/%2e%2e/admin/secret',
    ])('Should throw error if the request path contains an encoded dot segment: %s', (url) => {
      expect(() => {
        newRequest({
          headers: {
            host: 'localhost',
          },
          url,
        } as IncomingMessage)
      }).toThrow(RequestError)
    })

    it.each(['/foo/%2e%2e%2e/bar', '/foo/a%2e%2e/bar', '/foo?q=/%2e%2e/bar', '/foo%2ebar'])(
      'Should keep encoded dots that are not a dot segment: %s',
      (url) => {
        const req = newRequest({
          headers: {
            host: 'localhost',
          },
          url,
        } as IncomingMessage)
        expect(req.url).toBe(new URL(url, 'http://localhost').href)
      }
    )
  })

  describe('GlobalRequest', () => {
    it('should be overrode by Request', () => {
      expect(Request).not.toBe(GlobalRequest)
    })

    it('should be instance of GlobalRequest', () => {
      const req = new Request('http://localhost/')
      expect(req).toBeInstanceOf(GlobalRequest)
    })

    it('should be success to create instance from old light weight instance', async () => {
      const req = newRequest({
        method: 'GET',
        url: '/',
        headers: {
          host: 'localhost',
        },
        rawHeaders: ['host', 'localhost'],
      } as IncomingMessage)
      const req2 = new Request(req, {
        method: 'POST',
        body: 'foo',
      })
      expect(req2).toBeInstanceOf(GlobalRequest)
      expect(await req2.text()).toBe('foo')
    })

    it('should set `duplex: "half"` automatically if body is a ReadableStream', async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('bar'))
          controller.close()
        },
      })
      const req2 = new Request('http://localhost', {
        method: 'POST',
        body: stream,
      })
      expect(req2).toBeInstanceOf(GlobalRequest)
      expect(req2.text()).resolves.toBe('bar')
    })

    it('should skip to set `duplex: "half"` if init option is a Request object', async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('bar'))
          controller.close()
        },
      })
      const req = new Request('http://localhost', {
        method: 'POST',
        body: stream,
      })
      const req2 = new Request('http://localhost/subapp', req)
      expect(req2).toBeInstanceOf(GlobalRequest)
      expect(req2.text()).resolves.toBe('bar')
    })
  })
})

describe('util.inspect', () => {
  it('should show a lightweight request summary without creating a native Request', () => {
    const { inspect } = require('node:util')
    const req = newRequest({
      method: 'GET',
      url: '/',
      headers: {
        host: 'localhost',
      },
      rawHeaders: ['host', 'localhost'],
    } as IncomingMessage)

    expect(() => inspect(req)).not.toThrow()
    const result = inspect(req)
    expect(result).toContain('Request (lightweight)')
    expect(result).toContain('GET')
    expect(result).toContain('http://localhost/')
    expect(result).toContain('nativeRequest: undefined')
    expect(req[abortControllerKey]).toBeUndefined()
    expect(req).toBeInstanceOf(global.Request)
  })

  it('should include the native Request after cache creation', () => {
    const { inspect } = require('node:util')
    const req = newRequest({
      method: 'GET',
      url: '/',
      headers: {
        host: 'localhost',
      },
      rawHeaders: ['host', 'localhost'],
    } as IncomingMessage)

    // Access keepalive to trigger native Request creation via getRequestCache()
    req.keepalive

    const result = inspect(req)
    expect(result).toContain('Request (lightweight)')
    expect(result).toContain('nativeRequest: Request {')
    expect(req[abortControllerKey]).toBeDefined()
  })
})

describe('RequestError', () => {
  it('should have a static name property (class name)', () => {
    expect(RequestError.name).toBe('RequestError')
    expect(Object.hasOwn(RequestError, 'name')).toBe(true)
  })

  it('should have an instance name property', () => {
    const error = new RequestError('message')
    expect(error.name).toBe('RequestError')
    expect(Object.hasOwn(error, 'name')).toBe(true)
  })
})
