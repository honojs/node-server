/* eslint-disable @typescript-eslint/no-explicit-any */
// Define lightweight pseudo Response class and replace global.Response with it.

import type { OutgoingHttpHeaders } from 'node:http'

export const defaultContentType = 'text/plain; charset=UTF-8'

const responseCache = Symbol('responseCache')
const getResponseCache = Symbol('getResponseCache')
export const cacheKey = Symbol('cache')

export type InternalCache = [
  number,
  string | ReadableStream | null,
  Record<string, string> | [string, string][] | Headers | OutgoingHttpHeaders | undefined,
]
interface LightResponse {
  [responseCache]?: globalThis.Response
  [cacheKey]?: InternalCache
}

export const GlobalResponse = global.Response
export class Response {
  #body?: BodyInit | null
  #init?: ResponseInit

  static [Symbol.hasInstance](this: unknown, instance: unknown): boolean {
    if (this === Response) {
      return (
        instance instanceof GlobalResponse ||
        Function.prototype[Symbol.hasInstance].call(this, instance)
      )
    }
    return Function.prototype[Symbol.hasInstance].call(this, instance)
  }

  [getResponseCache](): globalThis.Response {
    // If `cacheKey` has been populated with a live `Headers` instance, the
    // user (or middleware) may have mutated it after construction. Use those
    // headers so the GlobalResponse reflects the current state.
    const cache = (this as LightResponse)[cacheKey]
    const liveHeaders = cache && cache[2] instanceof Headers ? cache[2] : undefined
    delete (this as LightResponse)[cacheKey]
    return ((this as LightResponse)[responseCache] ||= new GlobalResponse(
      this.#body,
      liveHeaders
        ? {
            status: this.#init?.status,
            statusText: this.#init?.statusText,
            headers: liveHeaders,
          }
        : this.#init
    ))
  }

  constructor(body?: BodyInit | null, init?: ResponseInit) {
    let headers: HeadersInit | undefined
    let liveHeaders: Headers | undefined
    this.#body = body
    if (init instanceof GlobalResponse) {
      const cachedGlobalResponse = (init as any)[responseCache]
      if (cachedGlobalResponse) {
        this.#init = cachedGlobalResponse
        // instantiate GlobalResponse cache and this object always returns value from global.Response
        this[getResponseCache]()
        return
      }
      this.#init = #init in init ? init.#init : init
      const isLive = (init as LightResponse)[cacheKey]?.[2] instanceof Headers
      headers = new Headers(init.headers)
      liveHeaders = isLive ? headers : undefined
    } else {
      this.#init = init
    }

    if (
      body == null ||
      typeof body === 'string' ||
      typeof (body as ReadableStream)?.getReader !== 'undefined' ||
      // a typed Blob supplies its own default content-type, which only the native Response applies
      (body instanceof Blob && !body.type) ||
      body instanceof Uint8Array
    ) {
      ;(this as any)[cacheKey] = [init?.status || 200, body ?? null, headers || init?.headers]
    } else if (liveHeaders) {
      // The default content-type describes the old body. Without it, the native Response picks the one for this body.
      if (!this.#init?.headers && liveHeaders.get('content-type') === defaultContentType) {
        liveHeaders.delete('content-type')
      }
      this.#init = {
        status: this.#init?.status,
        statusText: this.#init?.statusText,
        headers: liveHeaders,
      }
    }
  }

  get headers(): Headers {
    const cache = (this as LightResponse)[cacheKey] as InternalCache
    if (cache) {
      if (!(cache[2] instanceof Headers)) {
        cache[2] = new Headers(
          (cache[2] ||
            (cache[1] === null ? undefined : { 'content-type': defaultContentType })) as HeadersInit
        )
      }
      return cache[2]
    }
    return this[getResponseCache]().headers
  }

  get status() {
    return (
      ((this as LightResponse)[cacheKey] as InternalCache | undefined)?.[0] ??
      this[getResponseCache]().status
    )
  }

  get ok() {
    const status = this.status
    return status >= 200 && status < 300
  }
}
;['body', 'bodyUsed', 'redirected', 'statusText', 'trailers', 'type', 'url'].forEach((k) => {
  Object.defineProperty(Response.prototype, k, {
    get() {
      return this[getResponseCache]()[k]
    },
  })
})
;['arrayBuffer', 'blob', 'bytes', 'clone', 'formData', 'json', 'text'].forEach((k) => {
  Object.defineProperty(Response.prototype, k, {
    value: function () {
      return this[getResponseCache]()[k]()
    },
  })
})

Object.defineProperty(Response.prototype, Symbol.for('nodejs.util.inspect.custom'), {
  value: function (depth: number, options: object, inspectFn: Function) {
    const props: Record<string, unknown> = {
      status: this.status,
      headers: this.headers,
      ok: this.ok,
      nativeResponse: (this as LightResponse)[responseCache],
    }
    return `Response (lightweight) ${inspectFn(props, { ...options, depth: depth == null ? null : depth - 1 })}`
  },
})

Object.setPrototypeOf(Response, GlobalResponse)
Object.setPrototypeOf(Response.prototype, GlobalResponse.prototype)

// Fast path regex: matches http:// or https:// followed by RFC 3986 allowed chars.
// Character class covers unreserved + reserved chars plus `%` for percent-encoding.
// !  #-;  =  ?-[  ]  _  a-z  ~  A-Z (A-Z is within ?-[ range but listed for clarity)
const validRedirectUrl = /^https?:\/\/[!#-;=?-[\]_a-z~A-Z]+$/
const parseRedirectUrl = (url: string | URL): string => {
  if (url instanceof URL) {
    return url.href
  }
  if (validRedirectUrl.test(url)) {
    return url
  }
  return new URL(url).href
}

const validRedirectStatuses = new Set([301, 302, 303, 307, 308])

// Override Response.json() and Response.redirect() to return a LightweightResponse
// so the listener fast-path (cacheKey check) is hit instead of falling through to ReadableStream reading.
Object.defineProperty(Response, 'redirect', {
  value: function redirect(url: string | URL, status = 302): Response {
    if (!validRedirectStatuses.has(status)) {
      throw new RangeError('Invalid status code')
    }
    return new Response(null, {
      status,
      headers: { location: parseRedirectUrl(url) },
    })
  },
  writable: true,
  configurable: true,
})

Object.defineProperty(Response, 'json', {
  value: function json(data?: unknown, init?: ResponseInit): Response {
    const body = JSON.stringify(data)
    if (body === undefined) {
      throw new TypeError('The data is not JSON serializable')
    }
    const initHeaders = init?.headers
    let headers: Record<string, string> | Headers
    if (initHeaders) {
      headers = new Headers(initHeaders)
      if (!headers.has('content-type')) {
        headers.set('content-type', 'application/json')
      }
    } else {
      headers = { 'content-type': 'application/json' }
    }
    return new Response(body, {
      status: init?.status ?? 200,
      statusText: init?.statusText,
      headers,
    })
  },
  writable: true,
  configurable: true,
})
