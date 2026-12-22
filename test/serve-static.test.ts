import { Hono } from 'hono'
import type * as fs from 'node:fs'
import {
  appendFileSync,
  chmodSync,
  createReadStream,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { GlobalRequest } from './../src/request'
import { GlobalResponse } from './../src/response'
import type { ServeStaticOptions } from './../src/serve-static'
import { serveStatic } from './../src/serve-static'
import { createAdaptorServer } from './../src/server'
import { requestServer } from './helpers/request'

vi.mock('node:fs', async (importOriginal) => {
  const originalFs = await importOriginal<typeof fs>()
  return {
    ...originalFs,
    statSync: vi.fn(originalFs.statSync),
    createReadStream: vi.fn(originalFs.createReadStream),
  }
})

describe('Serve Static Middleware', () => {
  const app = new Hono<{
    Variables: {
      path: string
    }
  }>()

  app.use(
    '/static/*',
    serveStatic({
      root: './test/assets',
      onFound: (path, c) => {
        c.header('X-Custom', `Found the file at ${path}`)
        if (c.req.query('type')) {
          c.header('Content-Type', c.req.query('type'))
        }
      },
    })
  )
  app.use('/favicon.ico', serveStatic({ path: './test/assets/favicon.ico' }))
  app.use(
    '/dot-static/*',
    serveStatic({
      root: './test/assets',
      rewriteRequestPath: (path) => path.replace(/^\/dot-static/, '/.static'),
    })
  )

  app.use(
    '/static-with-context-path-route/*',
    async (c, next) => {
      c.set('path', '/static-with-context-path')
      await next()
    },
    serveStatic({
      root: './test/assets',
      rewriteRequestPath: (path, c) =>
        path.replace('static-with-context-path-route', c.get('path')),
    })
  )

  let notFoundMessage = ''
  app.use(
    '/on-not-found/*',
    serveStatic({
      root: './not-found',
      onNotFound: (path, c) => {
        notFoundMessage = `${path} is not found, request to ${c.req.path}`
      },
    })
  )

  app.use(
    '/static-with-precompressed/*',
    serveStatic({
      root: './test/assets',
      precompressed: true,
    })
  )

  const server = createAdaptorServer(app)

  describe('HTTP methods', () => {
    beforeEach(() => {
      vi.mocked(statSync).mockClear()
      vi.mocked(createReadStream).mockClear()
    })

    it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'PROPFIND'])(
      'Should pass %s requests to the next handler without accessing files',
      async (method) => {
        const rewriteRequestPath = vi.fn((path: string) => path)
        const onFound = vi.fn()
        const onNotFound = vi.fn()
        const app = new Hono().use(
          '/static/*',
          serveStatic({ root: './test/assets', rewriteRequestPath, onFound, onNotFound })
        )
        app.on(method, '/static/plain.txt', (c) => c.text('Handled downstream', 202))

        const res = await requestServer(createAdaptorServer(app), {
          method,
          path: '/static/plain.txt',
        })

        expect(res.status).toBe(202)
        expect(await res.text()).toBe('Handled downstream')
        expect(rewriteRequestPath).not.toHaveBeenCalled()
        expect(statSync).not.toHaveBeenCalled()
        expect(createReadStream).not.toHaveBeenCalled()
        expect(onFound).not.toHaveBeenCalled()
        expect(onNotFound).not.toHaveBeenCalled()
      }
    )

    it.each(['/static/plain.txt', '/static/does-not-exist.html'])(
      'Should return 404 for an unhandled POST request regardless of file existence - %s',
      async (path) => {
        const res = await requestServer(server, { method: 'POST', path })

        expect(res.status).toBe(404)
        expect(await res.text()).toBe('404 Not Found')
        expect(statSync).not.toHaveBeenCalled()
        expect(createReadStream).not.toHaveBeenCalled()
      }
    )
  })

  it('Should return index.html', async () => {
    const res = await requestServer(server, { method: 'GET', path: '/static/' })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('<h1>Hello Hono</h1>')
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(res.headers.get('x-custom')).toMatch(
      /Found the file at test[\/\\]assets[\/\\]static[\/\\]index\.html$/
    )
  })

  it('Should return hono.html', async () => {
    const res = await requestServer(server, { method: 'GET', path: '/static/hono.html' })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('<h1>This is Hono.html</h1>')
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
  })

  it('Should return correct headers for icons', async () => {
    const res = await requestServer(server, { method: 'GET', path: '/favicon.ico' })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/x-icon')
  })

  it('Should return correct headers and data for json files', async () => {
    const res = await requestServer(server, { method: 'GET', path: '/static/data.json' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      id: 1,
      name: 'Foo Bar',
      flag: true,
    })
    expect(res.headers.get('content-type')).toBe('application/json')
  })

  it('Should return correct headers and data for text', async () => {
    const res = await requestServer(server, { method: 'GET', path: '/static/plain.txt' })
    const stats = statSync(path.join(__dirname, 'assets', 'static', 'plain.txt'))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(res.headers.get('last-modified')).toBe(stats.mtime.toUTCString())
    expect(await res.text()).toBe('This is plain.txt')
  })

  it('Should return 404 for non-existent files', async () => {
    const res = await requestServer(server, {
      method: 'GET',
      path: '/static/does-not-exist.html',
    })
    expect(res.status).toBe(404)
    expect(res.headers.get('content-type')).toBe('text/plain; charset=UTF-8')
    expect(await res.text()).toBe('404 Not Found')
  })

  it('Should return 200 with rewriteRequestPath', async () => {
    const res = await requestServer(server, { method: 'GET', path: '/dot-static/plain.txt' })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(await res.text()).toBe('This is plain.txt')
  })

  it('Should return 404 with rewriteRequestPath', async () => {
    const res = await requestServer(server, {
      method: 'GET',
      path: '/dot-static/does-no-exists.txt',
    })
    expect(res.status).toBe(404)
  })

  it('Should return 200 with rewriteRequestPath with the context', async () => {
    const res = await requestServer(server, {
      method: 'GET',
      path: '/static-with-context-path-route/plain.txt',
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(await res.text()).toBe('This is plain.txt')
  })

  it('Should return 200 response to HEAD request', async () => {
    const res = await requestServer(server, { method: 'HEAD', path: '/static/plain.txt' })
    const stats = statSync(path.join(__dirname, 'assets', 'static', 'plain.txt'))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(res.headers.get('content-length')).toBe('17')
    expect(res.headers.get('last-modified')).toBe(stats.mtime.toUTCString())
    expect(res.body).toBeNull()
  })

  it('Should return correct headers and data with range headers', async () => {
    let res = await requestServer(server, {
      method: 'GET',
      path: '/static/plain.txt',
      headers: { range: '0-9' },
    })
    const stats = statSync(path.join(__dirname, 'assets', 'static', 'plain.txt'))
    expect(res.status).toBe(206)
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(res.headers.get('content-length')).toBe('10')
    expect(res.headers.get('content-range')).toBe('bytes 0-9/17')
    expect(res.headers.get('last-modified')).toBe(stats.mtime.toUTCString())
    expect(res.headers.get('date')).not.toBe(stats.mtime.toUTCString())
    expect(res.headers.get('date')).not.toBe(stats.birthtime.toUTCString())
    let text = await res.text()
    expect(text.length).toBe(10)
    expect(text).toBe('This is pl')

    res = await requestServer(server, {
      method: 'GET',
      path: '/static/plain.txt',
      headers: { range: '10-16' },
    })
    expect(res.status).toBe(206)
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(res.headers.get('content-length')).toBe('7')
    expect(res.headers.get('content-range')).toBe('bytes 10-16/17')
    text = await res.text()
    expect(text.length).toBe(7)
    expect(text).toBe('ain.txt')
  })

  it('Should return correct headers and data if client range exceeds the data size', async () => {
    const res = await requestServer(server, {
      method: 'GET',
      path: '/static/plain.txt',
      headers: { range: '0-20' },
    })
    expect(res.status).toBe(206)
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(res.headers.get('content-length')).toBe('17')
    expect(res.headers.get('content-range')).toBe('bytes 0-16/17')
    const text = await res.text()
    expect(text.length).toBe(17)
    expect(text).toBe('This is plain.txt')
  })

  it('Should handle invalid range header gracefully without NaN error', async () => {
    const res = await requestServer(server, {
      method: 'GET',
      path: '/static/plain.txt',
      headers: { range: 'hello' },
    })
    expect(res.status).toBe(206)
    expect(res.headers.get('content-length')).toBe('17')
    expect(res.headers.get('content-range')).toBe('bytes 0-16/17')
  })

  it('Should return the last N bytes for a suffix range', async () => {
    const res = await requestServer(server, {
      method: 'GET',
      path: '/static/plain.txt',
      headers: { range: 'bytes=-5' },
    })
    expect(res.status).toBe(206)
    expect(res.headers.get('content-length')).toBe('5')
    expect(res.headers.get('content-range')).toBe('bytes 12-16/17')
    expect(await res.text()).toBe('n.txt')
  })

  it('Should return the whole file for a suffix range exceeding the file size', async () => {
    const res = await requestServer(server, {
      method: 'GET',
      path: '/static/plain.txt',
      headers: { range: 'bytes=-100' },
    })
    expect(res.status).toBe(206)
    expect(res.headers.get('content-range')).toBe('bytes 0-16/17')
    expect(await res.text()).toBe('This is plain.txt')
  })

  it('Should return exactly 1 byte for range bytes=0-0', async () => {
    const res = await requestServer(server, {
      method: 'GET',
      path: '/static/plain.txt',
      headers: { range: 'bytes=0-0' },
    })
    expect(res.status).toBe(206)
    expect(res.headers.get('content-length')).toBe('1')
    expect(res.headers.get('content-range')).toBe('bytes 0-0/17')
    expect(await res.text()).toBe('T')
  })

  it('Should return 416 when the range start is beyond the end of the file', async () => {
    const res = await requestServer(server, {
      method: 'GET',
      path: '/static/plain.txt',
      headers: { range: 'bytes=100-200' },
    })
    expect(res.status).toBe(416)
    expect(res.headers.get('content-range')).toBe('bytes */17')
  })

  it('Should return 416 when the range start is beyond the file size, even if the window is small', async () => {
    const res = await requestServer(server, {
      method: 'GET',
      path: '/static/plain.txt',
      headers: { range: 'bytes=20-25' },
    })
    expect(res.status).toBe(416)
    expect(res.headers.get('content-range')).toBe('bytes */17')
  })

  it('Should return 416 when the range start is after the range end', async () => {
    const res = await requestServer(server, {
      method: 'GET',
      path: '/static/plain.txt',
      headers: { range: 'bytes=10-5' },
    })
    expect(res.status).toBe(416)
    expect(res.headers.get('content-range')).toBe('bytes */17')
  })

  it('Should return 416 for a zero-length suffix range', async () => {
    const res = await requestServer(server, {
      method: 'GET',
      path: '/static/plain.txt',
      headers: { range: 'bytes=-0' },
    })
    expect(res.status).toBe(416)
    expect(res.headers.get('content-range')).toBe('bytes */17')
  })

  it.each(['bytes=0-1x', 'bytes=x-1', 'bytes=0-1-2', 'bytes=-5-extra'])(
    'Should treat a malformed range as the whole file: %s',
    async (range) => {
      const res = await requestServer(server, {
        method: 'GET',
        path: '/static/plain.txt',
        headers: { range },
      })
      expect(res.status).toBe(206)
      expect(res.headers.get('content-range')).toBe('bytes 0-16/17')
      expect(await res.text()).toBe('This is plain.txt')
    }
  )

  it('Should return 416 instead of crashing for a range request on an empty file', async () => {
    const res = await requestServer(server, {
      method: 'GET',
      path: '/static/foo..bar.txt',
      headers: { range: 'bytes=0-0' },
    })
    expect(res.status).toBe(416)
    expect(res.headers.get('content-range')).toBe('bytes */0')
  })

  it('Should return 416 instead of crashing for a malformed range on an empty file', async () => {
    const res = await requestServer(server, {
      method: 'GET',
      path: '/static/foo..bar.txt',
      headers: { range: 'hello' },
    })
    expect(res.status).toBe(416)
    expect(res.headers.get('content-range')).toBe('bytes */0')
  })

  it('Should handle the `onNotFound` option', async () => {
    const res = await requestServer(server, { method: 'GET', path: '/on-not-found/foo.txt' })
    expect(res.status).toBe(404)
    expect(notFoundMessage).toMatch(
      /not-found[\/\\]on-not-found[\/\\]foo\.txt is not found, request to \/on-not-found\/foo\.txt$/
    )
  })

  it('Should handle the `onFound` option', async () => {
    const res = await requestServer(server, {
      method: 'GET',
      path: '/static/data.json?type=application/json;%20charset=utf-8',
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8')
  })

  it('Should handle double dots in URL', async () => {
    const res = await requestServer(server, { method: 'GET', path: '/static/../secret.txt' })
    expect(res.status).toBe(404)
  })

  // Skip on Windows as symlink behavior is different
  ;(process.platform === 'win32' ? it.skip : it)('Should follow symlinks', async () => {
    const symlinkPath = path.join(__dirname, 'assets', 'static', 'symlink.html')
    const symlinkTarget = path.join(__dirname, 'assets', 'static', 'index.html')
    try {
      // force: true so it doesn't throw if the symlink doesn't exist
      rmSync(symlinkPath, { force: true })
      symlinkSync(symlinkTarget, symlinkPath)

      const res = await requestServer(server, { method: 'GET', path: '/static/symlink.html' })
      expect(res.status).toBe(200)
      expect(await res.text()).toBe('<h1>Hello Hono</h1>')
    } finally {
      rmSync(symlinkPath, { force: true })
    }
  })

  it('Should handle URIError thrown while decoding URI component', async () => {
    const res = await requestServer(server, { method: 'GET', path: '/static/%c0%afsecret.txt' })
    expect(res.status).toBe(404)
  })

  it('Should handle an extension less files', async () => {
    const res = await requestServer(server, { method: 'GET', path: '/static/extensionless' })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/octet-stream')
    expect(await res.text()).toBe('Extensionless')
  })

  it('Should return a pre-compressed zstd response - /static-with-precompressed/hello.txt', async () => {
    // Check if it returns a normal response
    let res = await requestServer(server, {
      method: 'GET',
      path: '/static-with-precompressed/hello.txt',
    })
    let stats = statSync(path.join(__dirname, 'assets', 'static-with-precompressed', 'hello.txt'))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-length')).toBe('20')
    expect(res.headers.get('last-modified')).toBe(stats.mtime.toUTCString())
    expect(await res.text()).toBe('Hello Not Compressed')

    res = await requestServer(server, {
      method: 'GET',
      path: '/static-with-precompressed/hello.txt',
      headers: { 'accept-encoding': 'zstd' },
    })
    stats = statSync(path.join(__dirname, 'assets', 'static-with-precompressed', 'hello.txt.zst'))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-length')).toBe('21')
    expect(res.headers.get('content-encoding')).toBe('zstd')
    expect(res.headers.get('last-modified')).toBe(stats.mtime.toUTCString())
    expect(res.headers.get('vary')).toBe('Accept-Encoding')
    // the .zst asset is not really compressed, so the raw body can be asserted directly
    expect(await res.text()).toBe('Hello zstd Compressed')
  })

  it('Should return a pre-compressed brotli response - /static-with-precompressed/hello.txt', async () => {
    const res = await requestServer(server, {
      method: 'GET',
      path: '/static-with-precompressed/hello.txt',
      headers: { 'accept-encoding': 'wompwomp, gzip, br, deflate, zstd' },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-length')).toBe('19')
    expect(res.headers.get('content-encoding')).toBe('br')
    expect(res.headers.get('vary')).toBe('Accept-Encoding')
    // the .br asset is not really compressed, so the raw body can be asserted directly
    expect(await res.text()).toBe('Hello br Compressed')
  })

  it('Should not return a pre-compressed response - /static-with-precompressed/hello.txt', async () => {
    const res = await requestServer(server, {
      method: 'GET',
      path: '/static-with-precompressed/hello.txt',
      headers: { 'accept-encoding': 'wompwomp, unknown' },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-encoding')).toBeNull()
    expect(res.headers.get('vary')).toBeNull()
    expect(await res.text()).toBe('Hello Not Compressed')
  })

  it('Should return a pre-compressed response for an octet-stream file - /static-with-precompressed/hello.bin', async () => {
    const res = await requestServer(server, {
      method: 'GET',
      path: '/static-with-precompressed/hello.bin',
      headers: { 'accept-encoding': 'gzip, br, zstd' },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/octet-stream')
    expect(res.headers.get('content-length')).toBe('19')
    expect(res.headers.get('content-encoding')).toBe('br')
    expect(res.headers.get('vary')).toBe('Accept-Encoding')
    // the .br asset is not really compressed, so the raw body can be asserted directly
    expect(await res.text()).toBe('Hello br Compressed')
  })

  describe('Absolute path', () => {
    const rootPaths = [
      path.join(__dirname, 'assets'),
      __dirname + path.sep + '..' + path.sep + 'test' + path.sep + 'assets',
    ]
    rootPaths.forEach((root) => {
      describe(root, () => {
        const app = new Hono()
        const server = createAdaptorServer(app)
        app.use('/static/*', serveStatic({ root }))
        app.use('/favicon.ico', serveStatic({ path: root + path.sep + 'favicon.ico' }))

        it('Should return index.html', async () => {
          const res = await requestServer(server, { method: 'GET', path: '/static' })
          expect(res.status).toBe(200)
          expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
          expect(await res.text()).toBe('<h1>Hello Hono</h1>')
        })

        it('Should return correct headers and data for text', async () => {
          const res = await requestServer(server, { method: 'GET', path: '/static/plain.txt' })
          expect(res.status).toBe(200)
          expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
          expect(await res.text()).toBe('This is plain.txt')
        })
        it('Should return correct headers for icons', async () => {
          const res = await requestServer(server, { method: 'GET', path: '/favicon.ico' })
          expect(res.status).toBe(200)
          expect(res.headers.get('content-type')).toBe('image/x-icon')
        })
      })
    })
  })

  describe('Root and path combination tests', () => {
    const rootPaths = [
      path.join(__dirname, 'assets'),
      path.join(__dirname, 'assets'),
      __dirname + path.sep + '..' + path.sep + 'test' + path.sep + 'assets',
    ]
    const optionPaths = ['favicon.ico', '/favicon.ico']
    rootPaths.forEach((root) => {
      optionPaths.forEach((optionPath) => {
        describe(`${root} + ${optionPath}`, () => {
          const app = new Hono()
          const server = createAdaptorServer(app)

          app.use(
            '/favicon.ico',
            serveStatic({
              root,
              path: optionPath,
            })
          )

          it('Should return 200 response if both root and path set', async () => {
            const res = await requestServer(server, { method: 'GET', path: '/favicon.ico' })
            expect(res.status).toBe(200)
            expect(res.headers.get('content-type')).toBe('image/x-icon')
          })
        })
      })
    })
  })

  describe('Path traversal security tests', () => {
    const app = new Hono()
    const server = createAdaptorServer(app)
    app.use('/static/*', serveStatic({ root: './test/assets' }))

    it('Should prevent path traversal attacks with double dots', async () => {
      const res = await requestServer(server, { method: 'GET', path: '/static/../secret.txt' })
      expect(res.status).toBe(404)
    })

    it('Should prevent path traversal attacks with multiple levels', async () => {
      const res = await requestServer(server, {
        method: 'GET',
        path: '/static/../../package.json',
      })
      expect(res.status).toBe(404)
    })

    it('Should reject path traversal attacks with raw backslashes', async () => {
      const res = await requestServer(server, {
        method: 'GET',
        path: '/static/..\\..\\package.json',
      })
      expect(res.status).toBe(400)
    })

    it('Should prevent path traversal attacks with encoded dots', async () => {
      const res = await requestServer(server, {
        method: 'GET',
        path: '/static/%2e%2e%2fsecret.txt',
      })
      expect(res.status).toBe(404)
    })

    it('Should accept filename with double dots', async () => {
      const res = await requestServer(server, { method: 'GET', path: '/static/foo..bar.txt' })
      expect(res.status).toBe(200)
    })

    it.each(['/../secret.txt', '/static/../../secret.txt', '..', '\\secret.txt', '/static\\..\\x'])(
      'Should not serve a rewritten path with a dot-dot segment or a backslash - %s',
      async (rewritten) => {
        const onNotFound = vi.fn()
        const app = new Hono()
        app.use(
          '/static/*',
          serveStatic({
            root: './test/assets/static',
            rewriteRequestPath: () => rewritten,
            onNotFound,
          })
        )
        const server = createAdaptorServer(app)

        const res = await requestServer(server, { method: 'GET', path: '/static/plain.txt' })

        expect(res.status).toBe(404)
        expect(onNotFound).toHaveBeenCalledWith('/static/plain.txt', expect.anything())
      }
    )

    it.each(['/static/foo..bar.txt', './.static/plain.txt', '//static//plain.txt'])(
      'Should serve a rewritten path - %s',
      async (rewritten) => {
        const app = new Hono()
        app.use(
          '/static/*',
          serveStatic({ root: './test/assets', rewriteRequestPath: () => rewritten })
        )
        const server = createAdaptorServer(app)

        const res = await requestServer(server, { method: 'GET', path: '/static/plain.txt' })

        expect(res.status).toBe(200)
      }
    )
  })

  describe('Path mismatch security tests', () => {
    const app = new Hono()
    const server = createAdaptorServer(app)

    app.use('/static/admin/*', async (c, next) => {
      c.header('X-Authorized', 'true')
      await next()
    })

    app.use('/static/*', serveStatic({ root: './test/assets' }))

    it('Should not allow bypass via path mismatch between middleware and serveStatic', async () => {
      const res = await requestServer(server, { method: 'GET', path: '/static/admin/secret.txt' })
      expect(res.headers.get('x-authorized')).toBe('true')
      expect(await res.text()).toBe('secret')

      const res2 = await requestServer(server, {
        method: 'GET',
        path: '/static/admin%2Fsecret.txt',
      })
      expect(res2.status).toBe(404)
      expect(res2.headers.get('x-authorized')).toBeNull()
      expect(await res2.text()).not.toBe('secret')

      const res3 = await requestServer(server, {
        method: 'GET',
        path: '/static//admin/secret.txt',
      })
      expect(res3.status).toBe(404)

      const res4 = await requestServer(server, {
        method: 'GET',
        path: '/static/admin%5Csecret.txt',
      })
      expect(res4.status).toBe(404)
      expect(res4.headers.get('x-authorized')).toBeNull()
      expect(await res4.text()).not.toBe('secret')
    })
  })

  describe('Percent signs in request paths', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'node-server-serve-static-'))
    const staticRoot = path.join(root, 'static')
    for (const filePath of [
      '100%.txt',
      '100%/hello.txt',
      '%2Fadmin/secret.txt',
      'hello world.txt',
      '炎.txt',
    ]) {
      const fullPath = path.join(staticRoot, filePath)
      mkdirSync(path.dirname(fullPath), { recursive: true })
      writeFileSync(fullPath, `Hello in static/${filePath}`)
    }

    afterAll(() => rmSync(root, { recursive: true, force: true }))

    it.each([
      ['/static/%E7%82%8E.txt', 'static/炎.txt'],
      ['/static/hello%20world.txt', 'static/hello world.txt'],
    ])('Should decode URI strings - %s', async (url, filePath) => {
      const fileApp = new Hono().use('/static/*', serveStatic({ root }))
      const res = await requestServer(createAdaptorServer(fileApp), {
        method: 'GET',
        path: url,
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toMatch(/^text\/plain/)
      expect(await res.text()).toBe(`Hello in ${filePath}`)
    })

    it.each(['/static/100%25.txt', '/static/100%25/hello.txt', '/static/%2Fadmin/secret.txt'])(
      'Should skip paths containing percent signs by default - %s',
      async (url) => {
        const onNotFound = vi.fn()
        const rewriteRequestPath = vi.fn((filePath: string) => filePath)
        const fileApp = new Hono().use(
          '/static/*',
          serveStatic({ root, onNotFound, rewriteRequestPath })
        )

        const res = await requestServer(createAdaptorServer(fileApp), { method: 'GET', path: url })

        expect(res.status).toBe(404)
        expect(rewriteRequestPath).not.toHaveBeenCalled()
        expect(onNotFound).toHaveBeenCalledWith(url, expect.anything())
      }
    )

    it.each([
      ['/static/100%25.txt', 'static/100%.txt'],
      ['/static/100%25/hello.txt', 'static/100%/hello.txt'],
      ['/static/%2Fadmin/secret.txt', 'static/%2Fadmin/secret.txt'],
    ])('Should allow percent signs when opted in - %s', async (url, filePath) => {
      const fileApp = new Hono().use('/static/*', serveStatic({ root, allowPercentInPath: true }))

      const res = await requestServer(createAdaptorServer(fileApp), { method: 'GET', path: url })

      expect(res.status).toBe(200)
      expect(await res.text()).toBe(`Hello in ${filePath}`)
    })

    it('Should not bypass authentication through a second decode', async () => {
      const protectedApp = new Hono()
      const rewriteRequestPath = vi.fn((filePath: string) => filePath)
      protectedApp.use('/static/admin/*', async (c) => c.text('Unauthorized', 401))
      protectedApp.use('/static/*', serveStatic({ root: './test/assets', rewriteRequestPath }))
      const protectedServer = createAdaptorServer(protectedApp)

      for (const url of ['/static/admin/secret.txt', '/static/%61dmin/secret.txt']) {
        const protectedRes = await requestServer(protectedServer, { method: 'GET', path: url })
        expect(protectedRes.status).toBe(401)
        expect(await protectedRes.text()).toBe('Unauthorized')
      }

      const res = await requestServer(protectedServer, {
        method: 'GET',
        path: '/static/%%36%31dmin/secret.txt',
      })
      expect(res.status).toBe(404)
      expect(rewriteRequestPath).not.toHaveBeenCalled()
      expect(await res.text()).not.toBe('secret')
    })

    it.each([
      '/static/%%36%31dmin/secret.txt',
      '/static/%6%31dmin/secret.txt',
      '/static/%%361dmin/secret.txt',
    ])(
      'Should not bypass authentication through a second decode when percent signs are allowed - %s',
      async (url) => {
        const protectedApp = new Hono()
        protectedApp.use('/static/admin/*', async (c) => c.text('Unauthorized', 401))
        protectedApp.use(
          '/static/*',
          serveStatic({ root: './test/assets', allowPercentInPath: true })
        )

        const res = await requestServer(createAdaptorServer(protectedApp), {
          method: 'GET',
          path: url,
        })
        expect(res.status).toBe(404)
        expect(await res.text()).not.toBe('secret')
      }
    )

    it('Should pass the routed path and context to onNotFound, then continue', async () => {
      const fileApp = new Hono()
      let hookPath: string | undefined
      let contextPath: string | undefined
      fileApp.use(
        '/static/*',
        serveStatic({
          root,
          onNotFound: (requestPath, c) => {
            hookPath = requestPath
            contextPath = c.req.path
          },
        })
      )
      fileApp.get('/static/*', (c) => c.text('next handler', 202))

      const res = await requestServer(createAdaptorServer(fileApp), {
        method: 'GET',
        path: '/static/100%25.txt',
      })
      expect(res.status).toBe(202)
      expect(await res.text()).toBe('next handler')
      expect(hookPath).toBe('/static/100%25.txt')
      expect(contextPath).toBe(hookPath)
    })

    it.each(['/static/%2e%2e%5C100%.txt', '/static//100%.txt', '/static/%5C100%.txt'])(
      'Should retain path validation when opted in: %s',
      async (requestPath) => {
        const fileApp = new Hono()
        const rewriteRequestPath = vi.fn((requestPath: string) => requestPath)
        const onNotFound = vi.fn()
        fileApp.use(
          '/static/*',
          serveStatic({ root, allowPercentInPath: true, rewriteRequestPath, onNotFound })
        )
        const res = await requestServer(createAdaptorServer(fileApp), {
          method: 'GET',
          path: requestPath,
        })
        expect(res.status).toBe(404)
        expect(rewriteRequestPath).not.toHaveBeenCalled()
        expect(onNotFound).toHaveBeenCalledOnce()
      }
    )

    it('Should preserve the fixed path option for percent filenames', async () => {
      const fileApp = new Hono()
      fileApp.use('/static/*', serveStatic({ root, path: 'static/100%.txt' }))
      const res = await requestServer(createAdaptorServer(fileApp), {
        method: 'GET',
        path: '/static/100%25.txt',
      })
      expect(res.status).toBe(200)
      expect(await res.text()).toBe('Hello in static/100%.txt')
    })
  })

  describe('Stream error handling', () => {
    const testFile = path.join(__dirname, 'assets', 'static', 'plain.txt')
    console.log(testFile)
    let originalMode: number

    beforeEach(() => {
      const stats = statSync(testFile)
      originalMode = stats.mode
      // Remove read permission to trigger stream error
      chmodSync(testFile, 0o000)
    })

    afterEach(() => {
      chmodSync(testFile, originalMode)
    })

    // Skip on Windows as chmod doesn't work for file permissions
    ;(process.platform === 'win32' ? it.skip : it)(
      'Should handle read permission errors gracefully',
      async () => {
        const app = new Hono()
        app.use('/static/*', serveStatic({ root: './test/assets' }))
        const server = createAdaptorServer(app)
        await expect(
          requestServer(server, { method: 'GET', path: '/static/plain.txt' })
        ).rejects.toThrow()
      }
    )
  })
})

describe('Serve Static Middleware - files outside the root', () => {
  let dir: string
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'serve-static-'))
    writeFileSync(path.join(dir, 'secret.txt'), 'secret')
  })
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  // A request path is never an absolute Windows path, so this only applies to POSIX
  ;(process.platform === 'win32' ? it.skip : it)(
    'Should not serve a file from the filesystem root when root is omitted',
    async () => {
      const app = new Hono()
      app.use('*', serveStatic())
      const res = await app.request(path.join(dir, 'secret.txt'))
      expect(res.status).toBe(404)
    }
  )

  it('Should serve a file relative to the working directory when root is omitted', async () => {
    const app = new Hono()
    app.use('*', serveStatic())
    const res = await app.request('/test/assets/static/plain.txt')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('This is plain.txt')
  })
})

describe('Serve Static Middleware with wrong path', () => {
  it('Should show an error when the path is wrong', async () => {
    const logSpy = vi.spyOn(console, 'error')

    const app = new Hono<{
      Variables: {
        path: string
      }
    }>()

    app.use(
      '*',
      serveStatic({
        root: './public',
      })
    )

    expect(logSpy).toHaveBeenCalledWith(
      "serveStatic: root path './public' is not found, are you sure it's correct?"
    )
  })
})

describe('Serve Static Middleware - If-Range', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'node-server-static-'))
  const modified = 'Thu, 01 Jan 2026 00:00:00 GMT'
  const brModified = 'Fri, 02 Jan 2026 00:00:00 GMT'
  const files = [
    { name: 'file.txt', content: 'plain body', mtime: modified },
    { name: 'file.txt.br', content: 'br body', mtime: brModified },
  ]
  const app = new Hono()
  app.use('*', serveStatic({ root, precompressed: true }))
  const server = createAdaptorServer(app)

  beforeAll(() => {
    for (const { name, content, mtime } of files) {
      const file = path.join(root, name)
      writeFileSync(file, content)
      utimesSync(file, new Date(mtime), new Date(mtime))
    }
  })

  afterAll(() => {
    rmSync(root, { recursive: true })
  })

  const request = (ifRange: string, headers: Record<string, string> = {}) =>
    requestServer(server, {
      method: 'GET',
      path: '/file.txt',
      headers: { range: 'bytes=3-', 'if-range': ifRange, ...headers },
    })

  it('Should return the range when If-Range matches Last-Modified', async () => {
    const res = await request(modified)
    expect(res.status).toBe(206)
    expect(res.headers.get('content-range')).toBe('bytes 3-9/10')
    expect(await res.text()).toBe('in body')
  })

  it.each([
    ['an older date', 'Wed, 31 Dec 2025 23:59:59 GMT'],
    ['a newer date', brModified],
    ['an entity tag', '"etag"'],
    ['a weak entity tag', 'W/"etag"'],
    ['an invalid value', 'hello'],
  ])('Should return the whole file when If-Range is %s', async (_name, ifRange) => {
    const res = await request(ifRange)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-range')).toBeNull()
    expect(res.headers.get('content-length')).toBe('10')
    expect(await res.text()).toBe('plain body')
  })

  it('Should not return 416 when If-Range does not match', async () => {
    const res = await request('"etag"', { range: 'bytes=100-' })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('plain body')
  })

  it('Should compare If-Range with the precompressed file', async () => {
    let res = await request(brModified, { 'accept-encoding': 'br' })
    expect(res.status).toBe(206)
    expect(res.headers.get('content-encoding')).toBe('br')
    expect(await res.text()).toBe('body')

    res = await request(modified, { 'accept-encoding': 'br' })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-encoding')).toBe('br')
    expect(await res.text()).toBe('br body')
  })
})

describe('Serve Static Middleware - a file that grows while it is served', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'serve-static-'))
    writeFileSync(path.join(dir, 'growing.txt'), 'abc')
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('Should not send more bytes than the Content-Length', async () => {
    const app = new Hono()
    app.use(
      '*',
      serveStatic({
        root: dir,
        // runs after the file size is read, before the file is opened
        onFound: (filePath) => appendFileSync(filePath, 'HTTP/1.1 200 OK'),
      })
    )
    const res = await app.request('/growing.txt')
    expect(res.headers.get('content-length')).toBe('3')
    expect(await res.text()).toBe('abc')
  })

  it('Should send an empty body for an empty file', async () => {
    writeFileSync(path.join(dir, 'empty.txt'), '')
    const app = new Hono()
    app.use('*', serveStatic({ root: dir }))
    const res = await app.request('/empty.txt')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-length')).toBe('0')
    expect(await res.text()).toBe('')
  })
})

describe('Serve Static Middleware - onFound with native and lightweight Response', () => {
  let prevRequest: typeof global.Request
  let prevResponse: typeof global.Response

  beforeEach(() => {
    prevRequest = global.Request
    prevResponse = global.Response
    Object.defineProperty(global, 'Request', {
      value: GlobalRequest,
      writable: true,
    })
    Object.defineProperty(global, 'Response', {
      value: GlobalResponse,
      writable: true,
    })
    vi.mocked(createReadStream).mockClear()
  })

  afterEach(() => {
    Object.defineProperty(global, 'Request', {
      value: prevRequest,
      writable: true,
    })
    Object.defineProperty(global, 'Response', {
      value: prevResponse,
      writable: true,
    })
  })

  const createTestApp = (onFound: NonNullable<ServeStaticOptions['onFound']>) => {
    const app = new Hono()
    app.use(
      '/static/*',
      serveStatic({
        root: './test/assets',
        onFound,
      })
    )
    return app
  }

  describe('app.request() (native Response)', () => {
    it('Should include headers added and overridden in onFound for GET 200', async () => {
      expect(global.Response).toBe(GlobalResponse)
      const app = createTestApp((filePath, c) => {
        c.header('Cache-Control', 'public, max-age=3600')
        c.header('X-Custom', `Found: ${filePath}`)
        c.header('Content-Type', 'text/custom; charset=utf-8')
      })

      const res = await app.request('/static/plain.txt')
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toBe('public, max-age=3600')
      expect(res.headers.get('x-custom')).toMatch(
        /Found: test[\/\\]assets[\/\\]static[\/\\]plain\.txt$/
      )
      expect(res.headers.get('content-type')).toBe('text/custom; charset=utf-8')
      expect(res.headers.get('content-length')).toBe('17')
      expect(res.headers.get('last-modified')).not.toBeNull()
      expect(await res.text()).toBe('This is plain.txt')
    })

    it('Should include headers added and overridden in onFound for HEAD 200', async () => {
      expect(global.Response).toBe(GlobalResponse)
      const app = createTestApp((_filePath, c) => {
        c.header('Cache-Control', 'public, max-age=3600')
        c.header('Content-Type', 'text/custom')
      })

      const res = await app.request('/static/plain.txt', { method: 'HEAD' })
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toBe('public, max-age=3600')
      expect(res.headers.get('content-type')).toBe('text/custom')
      expect(res.headers.get('content-length')).toBe('17')
      expect(res.body).toBeNull()
    })

    it('Should include headers added and overridden in onFound for Range 206', async () => {
      expect(global.Response).toBe(GlobalResponse)
      const app = createTestApp((_filePath, c) => {
        c.header('Cache-Control', 'public, max-age=3600')
        c.header('Content-Type', 'text/custom')
      })

      const res = await app.request('/static/plain.txt', {
        headers: { range: 'bytes=0-9' },
      })
      expect(res.status).toBe(206)
      expect(res.headers.get('cache-control')).toBe('public, max-age=3600')
      expect(res.headers.get('content-type')).toBe('text/custom')
      expect(res.headers.get('accept-ranges')).toBe('bytes')
      expect(res.headers.get('content-range')).toBe('bytes 0-9/17')
      expect(res.headers.get('content-length')).toBe('10')
      expect(await res.text()).toBe('This is pl')
    })

    it('Should include headers added and overridden in onFound for Range 416', async () => {
      expect(global.Response).toBe(GlobalResponse)
      const onFound = vi.fn((_filePath, c) => {
        c.header('Cache-Control', 'no-store')
        c.header('Content-Type', 'text/custom')
      })
      const app = createTestApp(onFound)

      const res = await app.request('/static/plain.txt', {
        headers: { range: 'bytes=100-200' },
      })
      expect(onFound).toHaveBeenCalledOnce()
      expect(res.status).toBe(416)
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(res.headers.get('content-type')).toBe('text/custom')
      expect(res.headers.get('accept-ranges')).toBe('bytes')
      expect(res.headers.get('content-range')).toBe('bytes */17')
    })

    it.each<{
      label: string
      method: string
      headers?: Record<string, string>
      expectedStatus: number
      expectedBody: string | null
    }>([
      { label: 'GET 200', method: 'GET', expectedStatus: 200, expectedBody: 'This is plain.txt' },
      { label: 'HEAD 200', method: 'HEAD', expectedStatus: 200, expectedBody: null },
      {
        label: 'Range 206',
        method: 'GET',
        headers: { range: 'bytes=0-9' },
        expectedStatus: 206,
        expectedBody: 'This is pl',
      },
      {
        label: 'Range 416',
        method: 'GET',
        headers: { range: 'bytes=100-200' },
        expectedStatus: 416,
        expectedBody: null,
      },
    ])(
      'Should await async onFound before building Response for $label',
      async ({ method, headers, expectedStatus, expectedBody }) => {
        expect(global.Response).toBe(GlobalResponse)
        const app = createTestApp(async (_filePath, c) => {
          await Promise.resolve()
          c.header('X-Async-Header', 'applied')
        })

        const res = await app.request('/static/plain.txt', { method, headers })
        expect(res.status).toBe(expectedStatus)
        expect(res.headers.get('x-async-header')).toBe('applied')
        if (expectedBody === null) {
          expect(res.body).toBeNull()
        } else {
          expect(await res.text()).toBe(expectedBody)
        }
      }
    )

    it.each<{ label: string; method: string; headers?: Record<string, string> }>([
      { label: 'GET 200', method: 'GET' },
      { label: 'HEAD 200', method: 'HEAD' },
      { label: 'Range 206', method: 'GET', headers: { range: 'bytes=0-9' } },
      { label: 'Range 416', method: 'GET', headers: { range: 'bytes=100-200' } },
    ])('Should allow status override in onFound for $label', async ({ method, headers }) => {
      expect(global.Response).toBe(GlobalResponse)
      const app = createTestApp((_filePath, c) => {
        c.header('X-Status-Override', 'yes')
        c.status(201)
      })

      const res = await app.request('/static/plain.txt', { method, headers })
      expect(res.status).toBe(201)
      expect(res.headers.get('x-status-override')).toBe('yes')
    })

    it.each<{ label: string; headers?: Record<string, string> }>([
      { label: 'GET 200' },
      { label: 'Range 206', headers: { range: 'bytes=0-9' } },
    ])('Should not open a read stream when onFound throws for $label', async ({ headers }) => {
      expect(global.Response).toBe(GlobalResponse)
      const app = createTestApp(() => {
        throw new Error('onFound failed')
      })
      app.onError((err, c) => c.text(err.message, 500))

      const res = await app.request('/static/plain.txt', { headers })
      expect(res.status).toBe(500)
      expect(await res.text()).toBe('onFound failed')
      expect(createReadStream).not.toHaveBeenCalled()
    })
  })

  describe.each([
    { overrideGlobalObjects: false, label: 'overrideGlobalObjects: false (native Response)' },
    { overrideGlobalObjects: true, label: 'overrideGlobalObjects: true (lightweight Response)' },
  ])('createAdaptorServer with $label', ({ overrideGlobalObjects }) => {
    it.each([
      { label: 'GET 200', method: 'GET', headers: {}, expectedStatus: 200 },
      { label: 'HEAD 200', method: 'HEAD', headers: {}, expectedStatus: 200 },
      {
        label: 'Range 206',
        method: 'GET',
        headers: { range: 'bytes=0-9' },
        expectedStatus: 206,
      },
      {
        label: 'Range 416',
        method: 'GET',
        headers: { range: 'bytes=100-200' },
        expectedStatus: 416,
      },
    ])('Should include onFound headers for $label', async ({ method, headers, expectedStatus }) => {
      const app = createTestApp((_filePath, c) => {
        c.header('Cache-Control', 'public, max-age=3600')
        c.header('Content-Type', 'text/custom')
      })
      const adaptorServer = createAdaptorServer({
        fetch: app.fetch,
        overrideGlobalObjects,
      })

      const res = await requestServer(adaptorServer, {
        method,
        path: '/static/plain.txt',
        headers,
      })
      expect(res.status).toBe(expectedStatus)
      expect(res.headers.get('cache-control')).toBe('public, max-age=3600')
      expect(res.headers.get('content-type')).toBe('text/custom')
    })
  })
})
