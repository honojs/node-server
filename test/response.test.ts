import { createServer } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { GlobalResponse, Response as LightweightResponse, cacheKey } from '../src/response'

Object.defineProperty(global, 'Response', {
  value: LightweightResponse,
})

class NextResponse extends LightweightResponse {}

class UpperCaseStream extends TransformStream {
  constructor() {
    super({
      transform(chunk, controller) {
        controller.enqueue(
          new TextEncoder().encode(new TextDecoder().decode(chunk).toString().toUpperCase())
        )
      },
    })
  }
}

describe('Response', () => {
  let server: Server
  let port: number
  beforeAll(
    async () =>
      new Promise<void>((resolve) => {
        server = createServer((_, res) => {
          res.writeHead(200, {
            'Content-Type': 'application/json charset=UTF-8',
          })
          res.end(JSON.stringify({ status: 'ok' }))
        })
          .listen(0)
          .on('listening', () => {
            port = (server.address() as AddressInfo).port
            resolve()
          })
      })
  )

  afterAll(() => {
    server.close()
  })

  it('Should be overrode by Response', () => {
    expect(Response).not.toBe(GlobalResponse)
  })

  it('Compatibility with standard Response object', async () => {
    // response name not changed
    expect(Response.name).toEqual('Response')

    // response prototype chain not changed
    expect(new Response()).toBeInstanceOf(GlobalResponse)
    expect(new GlobalResponse()).toBeInstanceOf(Response)

    // `fetch()` and `Response` are not changed
    const fetchRes = await fetch(`http://localhost:${port}`)
    expect(new Response()).toBeInstanceOf(fetchRes.constructor)
    expect(fetchRes).toBeInstanceOf(Response)
    const resJson = await fetchRes.json()
    expect(fetchRes.headers.get('content-type')).toEqual('application/json charset=UTF-8')
    expect(resJson).toEqual({ status: 'ok' })

    // can only use new operator
    expect(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(Response as any)()
    }).toThrow()

    // support Response static method
    expect(Response.error).toEqual(expect.any(Function))
    expect(Response.json).toEqual(expect.any(Function))
    expect(Response.redirect).toEqual(expect.any(Function))

    // support other class to extends from Response
    expect(new NextResponse()).toBeInstanceOf(Response)
    expect(new GlobalResponse()).not.toBeInstanceOf(NextResponse)
    expect(new Response()).not.toBeInstanceOf(NextResponse)
  })

  it('Should use a native Response from fetch() as init', async () => {
    const fetchRes = await fetch(`http://localhost:${port}`)
    const res = new Response('body', fetchRes)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/json charset=UTF-8')
    expect(await res.text()).toBe('body')

    const created = new Response('body', new GlobalResponse(null, { status: 201 }))
    expect(created.status).toBe(201)
  })

  it('Should not lose header data', async () => {
    const parentResponse = new Response('OK', {
      headers: {
        'content-type': 'application/json',
      },
    })
    const childResponse = new Response('OK', parentResponse)
    parentResponse.headers.delete('content-type')
    expect(childResponse.headers.get('content-type')).toEqual('application/json')
  })

  it('Should preserve mutated headers when cloned before body access', () => {
    const parentResponse = new Response('hello', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
    parentResponse.headers.append('set-cookie', 'session=abc; Path=/; HttpOnly')

    const childResponse = new Response('hello', parentResponse)
    expect(childResponse.headers.get('set-cookie')).toEqual('session=abc; Path=/; HttpOnly')
    expect(childResponse.headers.get('content-type')).toEqual('application/json')
  })

  it('Should preserve mutated headers when cloned after body access', () => {
    const parentResponse = new Response('hello', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
    parentResponse.headers.append('set-cookie', 'session=xyz; Path=/; HttpOnly')

    const childResponse = new Response(parentResponse.body, parentResponse)
    expect(childResponse.headers.get('set-cookie')).toEqual('session=xyz; Path=/; HttpOnly')
    expect(childResponse.headers.get('content-type')).toEqual('application/json')
  })

  it('Should preserve status and statusText when headers are mutated', () => {
    const res = new Response('hello', {
      status: 201,
      statusText: 'Created',
      headers: { 'content-type': 'application/json' },
    })
    res.headers.append('set-cookie', 'session=abc; Path=/; HttpOnly')

    expect(res.status).toEqual(201)
    expect(res.statusText).toEqual('Created')
    expect(res.headers.get('set-cookie')).toEqual('session=abc; Path=/; HttpOnly')
  })

  it('Should preserve status from a native Response after materialization', () => {
    const nativeRedirect = new GlobalResponse(null, {
      status: 302,
      headers: { location: 'https://example.com/' },
    })
    const res = new Response(nativeRedirect.body, nativeRedirect)

    expect(res.status).toEqual(302)
    void res.body
    expect(res.status).toEqual(302)
    expect(res.headers.get('location')).toEqual('https://example.com/')
  })

  it('Should copy headers when rebuilding a response from fetch()', async () => {
    const upstream = await fetch(`http://localhost:${port}`)
    const rebuilt = new Response(upstream.body, upstream)
    rebuilt.headers.set('x-test', '1')
    expect(rebuilt.headers.get('x-test')).toEqual('1')
    expect(rebuilt.headers.get('content-type')).toEqual('application/json charset=UTF-8')
    expect(upstream.headers.get('x-test')).toBeNull()
    expect(await rebuilt.json()).toEqual({ status: 'ok' })
  })

  it('Nested constructors should not cause an error even if ReadableStream is specified', async () => {
    const stream = new Response('hono').body
    const parentResponse = new Response(stream)
    const upperCaseStream = new UpperCaseStream()
    const childResponse = new Response(
      parentResponse.body!.pipeThrough(upperCaseStream),
      parentResponse
    )
    expect(await childResponse.text()).toEqual('HONO')
  })

  describe('Response.bytes', () => {
    it('should return the body as Uint8Array', async () => {
      const res = new LightweightResponse('hello')
      const bytes = await (res as unknown as { bytes(): Promise<Uint8Array> }).bytes()
      expect(bytes).toBeInstanceOf(Uint8Array)
      expect(new TextDecoder().decode(bytes)).toBe('hello')
    })
  })

  describe('Response.json', () => {
    it('should return 200 with application/json content-type by default', () => {
      const res = Response.json({ hello: 'world' })
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('application/json')
    })

    it('should serialize data correctly', async () => {
      const data = { hello: 'world', num: 42, arr: [1, 2, 3] }
      const res = Response.json(data)
      expect(await res.json()).toEqual(data)
    })

    it('should use custom status from init', () => {
      const res = Response.json({ error: 'not found' }, { status: 404 })
      expect(res.status).toBe(404)
    })

    it('should preserve statusText from init', () => {
      const res = Response.json({ error: 'not found' }, { status: 404, statusText: 'Not Found' })
      expect(res.statusText).toBe('Not Found')
    })

    it('should preserve custom content-type from init headers', () => {
      const res = Response.json(
        { data: 'test' },
        { headers: { 'content-type': 'application/vnd.api+json' } }
      )
      expect(res.headers.get('content-type')).toBe('application/vnd.api+json')
    })

    it('should set application/json when init headers do not include content-type', () => {
      const res = Response.json({ data: 'test' }, { headers: { 'x-custom': 'value' } })
      expect(res.headers.get('content-type')).toBe('application/json')
      expect(res.headers.get('x-custom')).toBe('value')
    })

    it('should return a LightweightResponse with cacheKey set for the fast path', () => {
      const res = Response.json({ ok: true })
      expect(res).toBeInstanceOf(LightweightResponse)
      expect(cacheKey in res).toBe(true)
    })

    it('should throw for non-serializable data', () => {
      const circ: Record<string, unknown> = {}
      circ.self = circ
      expect(() => Response.json(circ)).toThrow(TypeError)
    })
  })

  describe('Response.redirect', () => {
    it('should return a 302 redirect by default', () => {
      const res = Response.redirect('https://example.com')
      expect(res.status).toBe(302)
      expect(res.headers.get('location')).toBe('https://example.com')
    })

    it('should use a custom redirect status', () => {
      const res = Response.redirect('https://example.com/new', 301)
      expect(res.status).toBe(301)
    })

    it('should accept a URL object', () => {
      const res = Response.redirect(new URL('https://example.com/path'))
      expect(res.headers.get('location')).toBe('https://example.com/path')
    })

    it('should throw for invalid status codes', () => {
      expect(() => Response.redirect('https://example.com', 200)).toThrow(RangeError)
    })

    it('should return a LightweightResponse with cacheKey set for the fast path', () => {
      const res = Response.redirect('https://example.com')
      expect(res).toBeInstanceOf(LightweightResponse)
      expect(cacheKey in res).toBe(true)
    })
  })

  describe('Fallback to GlobalResponse object', () => {
    it('Should return value from internal cache', () => {
      const res = new Response('Hello! Node!')
      res.headers.set('x-test', 'test')
      expect(res.headers.get('x-test')).toEqual('test')
      expect(res.status).toEqual(200)
      expect(res.ok).toEqual(true)
      expect(cacheKey in res).toBe(true)
    })

    it('Should return value from generated GlobalResponse object', () => {
      const res = new Response('Hello! Node!', {
        statusText: 'OK',
      })
      expect(res.statusText).toEqual('OK')
      expect(cacheKey in res).toBe(false)
    })
  })

  describe('Blob body', () => {
    it('Should fall back to GlobalResponse for a typed Blob so its type is the default content-type', () => {
      const res = new Response(new Blob(['x'], { type: 'image/png' }))
      expect(cacheKey in res).toBe(false)
      expect(res.headers.get('content-type')).toBe('image/png')
    })

    it('Should keep the lightweight fast path for an untyped Blob', () => {
      expect(cacheKey in new Response(new Blob(['x']))).toBe(true)
    })
  })

  describe('util.inspect', () => {
    it('should show a lightweight response summary before native Response creation', () => {
      const { inspect } = require('node:util')
      const res = new Response('Hello')

      expect(() => inspect(res)).not.toThrow()
      const result = inspect(res)
      expect(result).toContain('Response (lightweight)')
      expect(result).toContain('200')
      expect(result).toContain('nativeResponse: undefined')
      expect(res).toBeInstanceOf(GlobalResponse)
    })

    it('should include the native Response after cache creation', async () => {
      const { inspect } = require('node:util')
      const res = new Response('Hello', { statusText: 'OK' })

      // Access statusText to trigger native Response creation
      res.statusText

      const result = inspect(res)
      expect(result).toContain('Response (lightweight)')
      expect(result).toContain('nativeResponse: Response {')
    })
  })
})

describe('Copying a response whose headers changed after construction', () => {
  it.each([
    ['ArrayBuffer', () => new ArrayBuffer(2)],
    ['DataView', () => new DataView(new ArrayBuffer(2))],
    ['typed Blob', () => new Blob(['ok'], { type: 'text/html' })],
    ['URLSearchParams', () => new URLSearchParams({ a: '1' })],
    ['FormData', () => new FormData()],
  ])('Should keep them with a %s body', (_, body) => {
    const parent = new Response('ok', {
      status: 201,
      statusText: 'Made',
      headers: { 'x-removed': '1' },
    })
    parent.headers.append('set-cookie', 'a=1')
    parent.headers.append('set-cookie', 'b=2')
    parent.headers.delete('x-removed')

    const child = new Response(body(), parent)

    expect(child.headers.getSetCookie()).toEqual(['a=1', 'b=2'])
    expect(child.headers.has('x-removed')).toBe(false)
    expect(child.status).toBe(201)
    expect(child.statusText).toBe('Made')
  })

  it.each([
    ['FormData', () => new FormData(), /^multipart\/form-data; boundary=/],
    ['URLSearchParams', () => new URLSearchParams(), /^application\/x-www-form-urlencoded/],
    ['typed Blob', () => new Blob([], { type: 'text/html' }), /^text\/html$/],
  ])('Should use the content-type of a %s body', (_, body, contentType) => {
    const parent = new Response('ok')
    parent.headers.set('x-added', '1')

    const child = new Response(body(), parent)

    expect(child.headers.get('content-type')).toMatch(contentType)
    expect(child.headers.get('x-added')).toBe('1')
  })

  it('Should keep a content-type set after construction', () => {
    const parent = new Response('ok')
    parent.headers.set('content-type', 'application/octet-stream')

    const child = new Response(new ArrayBuffer(2), parent)

    expect(child.headers.get('content-type')).toBe('application/octet-stream')
  })
})
