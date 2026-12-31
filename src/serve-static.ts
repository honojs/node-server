import type { Context, Env, MiddlewareHandler } from 'hono'
import { getMimeType } from 'hono/utils/mime'
import type { Stats } from 'node:fs'
import { createReadStream, statSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createStreamBody } from './utils/stream'

export type ServeStaticOptions<E extends Env = Env> = {
  /**
   * Root path. Relative path is based on current working directory from which the app was started.
   */
  root?: string
  path?: string
  index?: string // default is 'index.html'
  precompressed?: boolean
  /** Allow percent signs in the routed request path. Defaults to false. */
  allowPercentInPath?: boolean
  rewriteRequestPath?: (path: string, c: Context<E>) => string
  onFound?: (path: string, c: Context<E>) => void | Promise<void>
  onNotFound?: (path: string, c: Context<E>) => void | Promise<void>
}

const COMPRESSIBLE_CONTENT_TYPE_REGEX =
  /^\s*(?:text\/[^;\s]+|application\/(?:javascript|json|xml|xml-dtd|ecmascript|dart|postscript|rtf|tar|toml|vnd\.dart|vnd\.ms-fontobject|vnd\.ms-opentype|wasm|x-httpd-php|x-javascript|x-ns-proxy-autoconfig|x-sh|x-tar|x-virtualbox-hdd|x-virtualbox-ova|x-virtualbox-ovf|x-virtualbox-vbox|x-virtualbox-vdi|x-virtualbox-vhd|x-virtualbox-vmdk|x-www-form-urlencoded)|font\/(?:otf|ttf)|image\/(?:bmp|vnd\.adobe\.photoshop|vnd\.microsoft\.icon|vnd\.ms-dds|x-icon|x-ms-bmp)|message\/rfc822|model\/gltf-binary|x-shader\/x-fragment|x-shader\/x-vertex|[^;\s]+?\+(?:json|text|xml|yaml))(?:[;\s]|$)/i
const ENCODINGS = {
  br: '.br',
  zstd: '.zst',
  gzip: '.gz',
} as const
const ENCODINGS_ORDERED_KEYS = Object.keys(ENCODINGS) as (keyof typeof ENCODINGS)[]

const getStats = (path: string) => {
  let stats: Stats | undefined
  try {
    stats = statSync(path)
  } catch {}
  return stats
}

type ByteRangeSpec =
  | { type: 'bounded'; start: number; end: number }
  | { type: 'open-ended'; start: number }
  | { type: 'suffix'; length: number }

type ByteRange = { start: number; end: number }

const BYTE_RANGE_PATTERN = /^(?:bytes=)?(?!-$)(\d*)-(\d*)$/

const parseByteRange = (range: string): ByteRangeSpec | undefined => {
  const match = range.match(BYTE_RANGE_PATTERN)
  if (!match) {
    return undefined
  }

  const [, start, end] = match

  if (start === '') {
    return { type: 'suffix', length: Number(end) }
  }

  if (end === '') {
    return { type: 'open-ended', start: Number(start) }
  }

  return { type: 'bounded', start: Number(start), end: Number(end) }
}

const resolveByteRange = (spec: ByteRangeSpec, size: number): ByteRange | undefined => {
  if (size === 0) {
    return undefined
  }

  if (spec.type === 'suffix') {
    if (spec.length === 0) {
      return undefined
    }

    return { start: Math.max(size - spec.length, 0), end: size - 1 }
  }

  const end = spec.type === 'bounded' ? Math.min(spec.end, size - 1) : size - 1
  if (spec.start >= size || spec.start > end) {
    return undefined
  }

  return { start: spec.start, end }
}

type Decoder = (str: string) => string

const tryDecode = (str: string, decoder: Decoder): string => {
  try {
    return decoder(str)
  } catch {
    // Decode only valid %xx sequences in chunks; keep undecodable parts as-is
    return str.replace(/(?:%[0-9A-Fa-f]{2})+/g, (match) => {
      try {
        return decoder(match)
      } catch {
        return match
      }
    })
  }
}

const tryDecodeURI = (str: string) => tryDecode(str, decodeURI)

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const serveStatic = <E extends Env = any>(
  options: ServeStaticOptions<E> = { root: '' }
): MiddlewareHandler<E> => {
  const root = options.root || ''
  const optionPath = options.path

  if (root !== '' && !existsSync(root)) {
    console.error(`serveStatic: root path '${root}' is not found, are you sure it's correct?`)
  }

  return async (c, next) => {
    // Do nothing if Response is already set
    if (c.finalized) {
      return next()
    }

    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      return next()
    }

    let filename: string

    if (optionPath) {
      filename = optionPath
    } else {
      try {
        filename = tryDecodeURI(c.req.path)
        if (
          c.req.path.includes('%') &&
          (!options.allowPercentInPath || filename !== c.req.path.replace(/%25/g, '%'))
        ) {
          throw new Error()
        }
        if (/(?:^|[\/\\])\.{1,2}(?:$|[\/\\])|[\/\\]{2,}|\\/.test(filename)) {
          throw new Error()
        }
      } catch {
        await options.onNotFound?.(c.req.path, c)
        return next()
      }
      if (options.rewriteRequestPath) {
        filename = options.rewriteRequestPath(filename, c)
        if (/(?:^|\/)\.\.(?:$|\/)|\\/.test(filename)) {
          await options.onNotFound?.(c.req.path, c)
          return next()
        }
      }
    }

    // Without a root, a path from the request is relative to the working directory, not to `/`.
    let path = join(root || (optionPath ? '' : '.'), filename)

    let stats = getStats(path)

    if (stats && stats.isDirectory()) {
      const indexFile = options.index ?? 'index.html'
      path = join(path, indexFile)
      stats = getStats(path)
    }

    if (!stats) {
      await options.onNotFound?.(path, c)
      return next()
    }

    const mimeType = getMimeType(path)
    c.header('Content-Type', mimeType || 'application/octet-stream')

    if (
      options.precompressed &&
      (!mimeType ||
        mimeType === 'application/octet-stream' ||
        COMPRESSIBLE_CONTENT_TYPE_REGEX.test(mimeType))
    ) {
      const acceptEncodingSet = new Set(
        c.req
          .header('Accept-Encoding')
          ?.split(',')
          .map((encoding) => encoding.trim())
      )

      for (const encoding of ENCODINGS_ORDERED_KEYS) {
        if (!acceptEncodingSet.has(encoding)) {
          continue
        }
        const precompressedStats = getStats(path + ENCODINGS[encoding])
        if (precompressedStats) {
          c.header('Content-Encoding', encoding)
          c.header('Vary', 'Accept-Encoding', { append: true })
          stats = precompressedStats
          path = path + ENCODINGS[encoding]
          break
        }
      }
    }

    const size = stats.size
    const lastModified = stats.mtime.toUTCString()
    const ifRange = c.req.header('if-range')
    // Ignore Range if the file is not the one the client has a part of. Only an exact
    // Last-Modified date can match, as no ETag is sent. See RFC 9110 Section 13.1.5.
    const range =
      ifRange === undefined || ifRange === lastModified ? c.req.header('range') || '' : ''
    c.header('Last-Modified', lastModified)

    if (c.req.method === 'HEAD') {
      c.header('Content-Length', size.toString())
      c.status(200)
      await options.onFound?.(path, c)
      return c.body(null)
    } else if (!range) {
      c.header('Content-Length', size.toString())
      c.status(200)
      await options.onFound?.(path, c)
      if (size === 0) {
        return c.body(null)
      }
      // Stop at the size sent as Content-Length, even if the file grows while it is read.
      return c.body(createStreamBody(createReadStream(path, { end: size - 1 })))
    } else {
      c.header('Accept-Ranges', 'bytes')

      // Preserve the existing behavior of serving the whole representation for
      // a malformed range.
      const rangeSpec: ByteRangeSpec = parseByteRange(range) ?? {
        type: 'open-ended',
        start: 0,
      }
      const resolvedRange = resolveByteRange(rangeSpec, size)

      if (!resolvedRange) {
        c.header('Content-Range', `bytes */${size}`)
        c.status(416)
        await options.onFound?.(path, c)
        return c.body(null)
      } else {
        const { start, end } = resolvedRange
        const chunkSize = end - start + 1

        c.header('Content-Length', chunkSize.toString())
        c.header('Content-Range', `bytes ${start}-${end}/${size}`)
        c.status(206)
        await options.onFound?.(path, c)
        return c.body(createStreamBody(createReadStream(path, { start, end })))
      }
    }
  }
}
