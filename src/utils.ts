import type { OutgoingHttpHeaders } from 'node:http'
import type { Http2ServerResponse } from 'node:http2'
import type { Writable } from 'node:stream'

export async function readWithoutBlocking(
  readPromise: Promise<ReadableStreamReadResult<Uint8Array>>
): Promise<ReadableStreamReadResult<Uint8Array> | undefined> {
  return Promise.race([readPromise, Promise.resolve().then(() => Promise.resolve(undefined))])
}

export function writeFromReadableStreamDefaultReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  writable: Writable,
  currentReadPromise?: Promise<ReadableStreamReadResult<Uint8Array>> | undefined
) {
  const cancel = (error?: unknown) => {
    reader.cancel(error).catch(() => {})
  }

  const stream = (writable as unknown as Partial<Http2ServerResponse>).stream
  if (writable.destroyed || stream?.closed || stream?.destroyed) {
    cancel()
    return reader.closed
  }

  writable.on('close', cancel)
  writable.on('error', cancel)
  ;(currentReadPromise ?? reader.read()).then(flow, handleStreamError)

  return reader.closed.finally(() => {
    writable.off('close', cancel)
    writable.off('error', cancel)
  })

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function handleStreamError(error: any) {
    // A stream can error with no reason (e.g. `controller.error()`); the response is still incomplete.
    writable.destroy(error || new Error('The response body stream errored'))
  }

  function onDrain() {
    reader.read().then(flow, handleStreamError)
  }

  function flow({ done, value }: ReadableStreamReadResult<Uint8Array>): void {
    try {
      if (done) {
        writable.end()
      } else if (!writable.write(value)) {
        writable.once('drain', onDrain)
      } else {
        // Do not return this promise. Returning it makes the promise of the current `then` wait for
        // the next read, so while `write()` keeps returning `true` every chunk adds a promise to a
        // chain that is only released when the stream ends.
        reader.read().then(flow, handleStreamError)
      }
    } catch (e) {
      handleStreamError(e)
    }
  }
}

export function writeFromReadableStream(stream: ReadableStream<Uint8Array>, writable: Writable) {
  if (stream.locked) {
    throw new TypeError('ReadableStream is locked.')
  } else if (writable.destroyed) {
    stream.cancel().catch(() => {})
    return
  }

  return writeFromReadableStreamDefaultReader(stream.getReader(), writable)
}

export const buildOutgoingHttpHeaders = (
  headers: Headers | HeadersInit | null | undefined,
  defaultContentType: string | undefined
): OutgoingHttpHeaders => {
  const res: OutgoingHttpHeaders = {}
  if (!(headers instanceof Headers)) {
    headers = new Headers(headers ?? undefined)
  }

  if (headers.has('set-cookie')) {
    const cookies = []
    for (const [k, v] of headers) {
      if (k === 'set-cookie') {
        cookies.push(v)
      } else {
        res[k] = v
      }
    }
    if (cookies.length > 0) {
      res['set-cookie'] = cookies
    }
  } else {
    for (const [k, v] of headers) {
      res[k] = v
    }
  }

  if (defaultContentType) {
    res['content-type'] ??= defaultContentType
  }

  return res
}
