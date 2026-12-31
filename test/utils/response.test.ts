import { Hono } from 'hono'
import type { HttpBindings } from '../../src/'
import { createAdaptorServer } from '../../src/server'
import { RESPONSE_ALREADY_SENT } from '../../src/utils/response'
import { X_ALREADY_SENT } from '../../src/utils/response/constants'
import { requestServer } from '../helpers/request'

describe('RESPONSE_ALREADY_SENT', () => {
  const app = new Hono<{ Bindings: HttpBindings }>()
  app.get('/', (c) => {
    const { outgoing } = c.env
    outgoing.writeHead(200, { 'Content-Type': 'text/plain' })
    outgoing.end('Hono!')
    return RESPONSE_ALREADY_SENT
  })
  const server = createAdaptorServer(app)

  it('Should return 200 response - GET /', async () => {
    const res = await requestServer(server, { method: 'GET', path: '/' })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toMatch('text/plain')
    expect(await res.text()).toBe('Hono!')
  })

  it('Should not write headers again when middleware sets a header before or after next() on RESPONSE_ALREADY_SENT', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const appWithMiddleware = new Hono<{ Bindings: HttpBindings }>()
      appWithMiddleware.use('/before', async (c, next) => {
        c.header('X-Before', 'value')
        await next()
      })
      appWithMiddleware.use('/after', async (c, next) => {
        await next()
        c.header('X-After', 'value')
      })
      appWithMiddleware.get('*', (c) => {
        const { outgoing } = c.env
        outgoing.writeHead(200, { 'Content-Type': 'text/plain' })
        outgoing.end('Hono!')
        return RESPONSE_ALREADY_SENT
      })
      const middlewareServer = createAdaptorServer(appWithMiddleware)

      for (const path of ['/before', '/after']) {
        const res = await requestServer(middlewareServer, { method: 'GET', path })
        expect(res.status).toBe(200)
        expect(await res.text()).toBe('Hono!')
      }
      expect(errorSpy).not.toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
    }
  })

  it.each<{ name: string; headers: HeadersInit }>([
    { name: 'plain object headers', headers: { [X_ALREADY_SENT]: 'true' } },
    { name: 'Headers instance', headers: new Headers({ [X_ALREADY_SENT]: 'true' }) },
    {
      name: 'header entries',
      headers: [[X_ALREADY_SENT, 'true']],
    },
    { name: 'uppercase header name', headers: { 'X-Hono-Already-Sent': 'true' } },
  ])(
    'Should honor X_ALREADY_SENT on lightweight Response with $name (sync and async)',
    async ({ headers }) => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const localApp = new Hono<{ Bindings: HttpBindings }>()
        localApp.get('/sync', (c) => {
          const { outgoing } = c.env
          outgoing.writeHead(200, { 'Content-Type': 'text/plain' })
          outgoing.end('Sync!')
          return new Response(null, { headers })
        })
        localApp.get('/async', async (c) => {
          const { outgoing } = c.env
          outgoing.writeHead(200, { 'Content-Type': 'text/plain' })
          outgoing.end('Async!')
          return new Response(null, { headers })
        })
        const localServer = createAdaptorServer(localApp)

        const syncRes = await requestServer(localServer, { method: 'GET', path: '/sync' })
        expect(syncRes.status).toBe(200)
        expect(await syncRes.text()).toBe('Sync!')

        const asyncRes = await requestServer(localServer, { method: 'GET', path: '/async' })
        expect(asyncRes.status).toBe(200)
        expect(await asyncRes.text()).toBe('Async!')

        expect(errorSpy).not.toHaveBeenCalled()
      } finally {
        errorSpy.mockRestore()
      }
    }
  )
})
