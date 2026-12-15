import { Hono } from 'hono'
import request from 'supertest'
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { serveStatic } from './../src/serve-static'
import { createAdaptorServer } from './../src/server'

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

  it('Should return index.html', async () => {
    const res = await request(server).get('/static/')
    expect(res.status).toBe(200)
    expect(res.text).toBe('<h1>Hello Hono</h1>')
    expect(res.headers['content-type']).toBe('text/html; charset=utf-8')
    expect(res.headers['x-custom']).toMatch(
      /Found the file at test[\/\\]assets[\/\\]static[\/\\]index\.html$/
    )
  })

  it('Should return hono.html', async () => {
    const res = await request(server).get('/static/hono.html')
    expect(res.status).toBe(200)
    expect(res.text).toBe('<h1>This is Hono.html</h1>')
    expect(res.headers['content-type']).toBe('text/html; charset=utf-8')
  })

  it('Should return correct headers for icons', async () => {
    const res = await request(server).get('/favicon.ico')
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('image/x-icon')
  })

  it('Should return correct headers and data for json files', async () => {
    const res = await request(server).get('/static/data.json')
    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      id: 1,
      name: 'Foo Bar',
      flag: true,
    })
    expect(res.headers['content-type']).toBe('application/json')
  })

  it('Should return correct headers and data for text', async () => {
    const res = await request(server).get('/static/plain.txt')
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8')
    expect(res.text).toBe('This is plain.txt')
  })

  it('Should return 404 for non-existent files', async () => {
    const res = await request(server).get('/static/does-not-exist.html')
    expect(res.status).toBe(404)
    expect(res.headers['content-type']).toBe('text/plain; charset=UTF-8')
    expect(res.text).toBe('404 Not Found')
  })

  it('Should return 200 with rewriteRequestPath', async () => {
    const res = await request(server).get('/dot-static/plain.txt')
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8')
    expect(res.text).toBe('This is plain.txt')
  })

  it('Should return 404 with rewriteRequestPath', async () => {
    const res = await request(server).get('/dot-static/does-no-exists.txt')
    expect(res.status).toBe(404)
  })

  it('Should return 200 with rewriteRequestPath with the context', async () => {
    const res = await request(server).get('/static-with-context-path-route/plain.txt')
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8')
    expect(res.text).toBe('This is plain.txt')
  })

  it('Should return 200 response to HEAD request', async () => {
    const res = await request(server).head('/static/plain.txt')
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8')
    expect(res.headers['content-length']).toBe('17')
    expect(res.text).toBe(undefined)
  })

  it('Should return correct headers and data with range headers', async () => {
    let res = await request(server).get('/static/plain.txt').set('range', '0-9')
    expect(res.status).toBe(206)
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8')
    expect(res.headers['content-length']).toBe('10')
    expect(res.headers['content-range']).toBe('bytes 0-9/17')
    expect(res.text.length).toBe(10)
    expect(res.text).toBe('This is pl')

    res = await request(server).get('/static/plain.txt').set('range', '10-16')
    expect(res.status).toBe(206)
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8')
    expect(res.headers['content-length']).toBe('7')
    expect(res.headers['content-range']).toBe('bytes 10-16/17')
    expect(res.text.length).toBe(7)
    expect(res.text).toBe('ain.txt')
  })

  it('Should return correct headers and data if client range exceeds the data size', async () => {
    const res = await request(server).get('/static/plain.txt').set('range', '0-20')
    expect(res.status).toBe(206)
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8')
    expect(res.headers['content-length']).toBe('17')
    expect(res.headers['content-range']).toBe('bytes 0-16/17')
    expect(res.text.length).toBe(17)
    expect(res.text).toBe('This is plain.txt')
  })

  it('Should handle invalid range header gracefully without NaN error', async () => {
    const res = await request(server).get('/static/plain.txt').set('range', 'hello')
    expect(res.status).toBe(206)
    expect(res.headers['content-length']).toBe('17')
    expect(res.headers['content-range']).toBe('bytes 0-16/17')
  })

  it('Should handle the `onNotFound` option', async () => {
    const res = await request(server).get('/on-not-found/foo.txt')
    expect(res.status).toBe(404)
    expect(notFoundMessage).toMatch(
      /not-found[\/\\]on-not-found[\/\\]foo\.txt is not found, request to \/on-not-found\/foo\.txt$/
    )
  })

  it('Should handle the `onFound` option', async () => {
    const res = await request(server).get(
      '/static/data.json?type=application/json;%20charset=utf-8'
    )
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('application/json; charset=utf-8')
  })

  it('Should handle double dots in URL', async () => {
    const res = await request(server).get('/static/../secret.txt')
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

      const res = await request(server).get('/static/symlink.html')
      expect(res.status).toBe(200)
      expect(res.text).toBe('<h1>Hello Hono</h1>')
    } finally {
      rmSync(symlinkPath, { force: true })
    }
  })

  it('Should handle URIError thrown while decoding URI component', async () => {
    const res = await request(server).get('/static/%c0%afsecret.txt')
    expect(res.status).toBe(404)
  })

  it('Should handle an extension less files', async () => {
    const res = await request(server).get('/static/extensionless')
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('application/octet-stream')
    expect(res.body.toString()).toBe('Extensionless')
  })

  it('Should return a pre-compressed zstd response - /static-with-precompressed/hello.txt', async () => {
    // Check if it returns a normal response
    let res = await request(server).get('/static-with-precompressed/hello.txt')
    expect(res.status).toBe(200)
    expect(res.headers['content-length']).toBe('20')
    expect(res.text).toBe('Hello Not Compressed')

    res = await request(server)
      .get('/static-with-precompressed/hello.txt')
      .set('Accept-Encoding', 'zstd')
    expect(res.status).toBe(200)
    expect(res.headers['content-length']).toBe('21')
    expect(res.headers['content-encoding']).toBe('zstd')
    expect(res.headers['vary']).toBe('Accept-Encoding')
    expect(res.text).toBe('Hello zstd Compressed')
  })

  it('Should return a pre-compressed brotli response - /static-with-precompressed/hello.txt', async () => {
    const res = await request(server)
      .get('/static-with-precompressed/hello.txt')
      .set('Accept-Encoding', 'wompwomp, gzip, br, deflate, zstd')
    expect(res.status).toBe(200)
    expect(res.headers['content-length']).toBe('19')
    expect(res.headers['content-encoding']).toBe('br')
    expect(res.headers['vary']).toBe('Accept-Encoding')
    expect(res.text).toBe('Hello br Compressed')
  })

  it('Should not return a pre-compressed response - /static-with-precompressed/hello.txt', async () => {
    const res = await request(server)
      .get('/static-with-precompressed/hello.txt')
      .set('Accept-Encoding', 'wompwomp, unknown')
    expect(res.status).toBe(200)
    expect(res.headers['content-encoding']).toBeUndefined()
    expect(res.headers['vary']).toBeUndefined()
    expect(res.text).toBe('Hello Not Compressed')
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
          const res = await request(server).get('/static')
          expect(res.status).toBe(200)
          expect(res.headers['content-type']).toBe('text/html; charset=utf-8')
          expect(res.text).toBe('<h1>Hello Hono</h1>')
        })

        it('Should return correct headers and data for text', async () => {
          const res = await request(server).get('/static/plain.txt')
          expect(res.status).toBe(200)
          expect(res.headers['content-type']).toBe('text/plain; charset=utf-8')
          expect(res.text).toBe('This is plain.txt')
        })
        it('Should return correct headers for icons', async () => {
          const res = await request(server).get('/favicon.ico')
          expect(res.status).toBe(200)
          expect(res.headers['content-type']).toBe('image/x-icon')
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
            const res = await request(server).get('/favicon.ico')
            expect(res.status).toBe(200)
            expect(res.headers['content-type']).toBe('image/x-icon')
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
      const res = await request(server).get('/static/../secret.txt')
      expect(res.status).toBe(404)
    })

    it('Should prevent path traversal attacks with multiple levels', async () => {
      const res = await request(server).get('/static/../../package.json')
      expect(res.status).toBe(404)
    })

    it('Should prevent path traversal attacks with mixed separators', async () => {
      const res = await request(server).get('/static/..\\..\\package.json')
      expect(res.status).toBe(404)
    })

    it('Should prevent path traversal attacks with encoded dots', async () => {
      const res = await request(server).get('/static/%2e%2e%2fsecret.txt')
      expect(res.status).toBe(404)
    })

    it('Should accept filename with double dots', async () => {
      const res = await request(server).get('/static/foo..bar.txt')
      expect(res.status).toBe(200)
    })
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
      const res = await request(server).get('/static/admin/secret.txt')
      expect(res.headers['x-authorized']).toBe('true')
      expect(res.text).toBe('secret')

      const res2 = await request(server).get('/static/admin%2Fsecret.txt')
      expect(res2.status).toBe(404)
      expect(res2.headers['x-authorized']).toBeUndefined()
      expect(res2.text).not.toBe('secret')

      const res3 = await request(server).get('/static//admin/secret.txt')
      expect(res3.status).toBe(404)

      const res4 = await request(server).get('/static/admin%5Csecret.txt')
      expect(res4.status).toBe(404)
      expect(res4.headers['x-authorized']).toBeUndefined()
      expect(res4.text).not.toBe('secret')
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
      const res = await request(createAdaptorServer(fileApp)).get(url)
      expect(res.status).toBe(200)
      expect(res.headers['content-type']).toMatch(/^text\/plain/)
      expect(res.text).toBe(`Hello in ${filePath}`)
    })

    it.each(['/static/100%25.txt', '/static/100%25/hello.txt', '/static/%2Fadmin/secret.txt'])(
      'Should skip paths containing percent signs by default - %s',
      async (url) => {
        const onNotFound = jest.fn()
        const rewriteRequestPath = jest.fn((filePath: string) => filePath)
        const fileApp = new Hono().use(
          '/static/*',
          serveStatic({ root, onNotFound, rewriteRequestPath })
        )

        const res = await request(createAdaptorServer(fileApp)).get(url)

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

      const res = await request(createAdaptorServer(fileApp)).get(url)

      expect(res.status).toBe(200)
      expect(res.text).toBe(`Hello in ${filePath}`)
    })

    it('Should not bypass authentication through a second decode', async () => {
      const protectedApp = new Hono()
      const rewriteRequestPath = jest.fn((filePath: string) => filePath)
      protectedApp.use('/static/admin/*', async (c) => c.text('Unauthorized', 401))
      protectedApp.use('/static/*', serveStatic({ root: './test/assets', rewriteRequestPath }))
      const protectedServer = createAdaptorServer(protectedApp)

      for (const url of ['/static/admin/secret.txt', '/static/%61dmin/secret.txt']) {
        const protectedRes = await request(protectedServer).get(url)
        expect(protectedRes.status).toBe(401)
        expect(protectedRes.text).toBe('Unauthorized')
      }

      const res = await request(protectedServer).get('/static/%%36%31dmin/secret.txt')
      expect(res.status).toBe(404)
      expect(rewriteRequestPath).not.toHaveBeenCalled()
      expect(res.text).not.toBe('secret')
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

        const res = await request(createAdaptorServer(protectedApp)).get(url)
        expect(res.status).toBe(404)
        expect(res.text).not.toBe('secret')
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

      const res = await request(createAdaptorServer(fileApp)).get('/static/100%25.txt')
      expect(res.status).toBe(202)
      expect(res.text).toBe('next handler')
      expect(hookPath).toBe('/static/100%25.txt')
      expect(contextPath).toBe(hookPath)
    })

    it.each(['/static/%2e%2e%5C100%.txt', '/static//100%.txt', '/static/%5C100%.txt'])(
      'Should retain path validation when opted in: %s',
      async (requestPath) => {
        const fileApp = new Hono()
        const rewriteRequestPath = jest.fn((requestPath: string) => requestPath)
        const onNotFound = jest.fn()
        fileApp.use(
          '/static/*',
          serveStatic({ root, allowPercentInPath: true, rewriteRequestPath, onNotFound })
        )
        const res = await request(createAdaptorServer(fileApp)).get(requestPath)
        expect(res.status).toBe(404)
        expect(rewriteRequestPath).not.toHaveBeenCalled()
        expect(onNotFound).toHaveBeenCalledTimes(1)
      }
    )

    it('Should preserve the fixed path option for percent filenames', async () => {
      const fileApp = new Hono()
      fileApp.use('/static/*', serveStatic({ root, path: 'static/100%.txt' }))
      const res = await request(createAdaptorServer(fileApp)).get('/static/100%25.txt')
      expect(res.status).toBe(200)
      expect(res.text).toBe('Hello in static/100%.txt')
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
        await expect(request(server).get('/static/plain.txt')).rejects.toThrow()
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
    const logSpy = jest.spyOn(console, 'error')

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
      // eslint-disable-next-line quotes
      "serveStatic: root path './public' is not found, are you sure it's correct?"
    )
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
        // runs after the file size is read, before the file is read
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
