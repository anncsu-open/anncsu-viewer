// A fetch that serves a directory as if it were a static file server with
// range requests, so the reader can be tested without a network.

import { open, readFile, stat } from 'node:fs/promises'
import { resolve, sep } from 'node:path'

export interface RequestRecord {
  url: string
  /** The Range header as sent, if any. */
  range: string | null
  status: number
  /** Bytes in the response body. */
  bytes: number
  /** The AbortSignal the request carried, if any. */
  signal?: AbortSignal
  /** The cache mode asked, if any. */
  cache?: RequestCache
  /** Set when the request was aborted before it was answered. */
  aborted?: boolean
}

export interface FileFetch {
  (input: RequestInfo | URL, init?: RequestInit): Promise<Response>
  /** How many requests were made, whatever their outcome. */
  requests: number
  /** Every request, in order. */
  log: RequestRecord[]
  /**
   * Reports `total` as the file's size in Content-Range for the next `times`
   * responses for `path` (relative to the root), as if the file had been
   * replaced on the server after the collection was read.
   */
  reportSize(path: string, total: number, times?: number): void
  /** Answers every request for `path` with `status` and an empty body, as for a file gone. */
  respond(path: string, status: number): void
  /** When true, answers 200 with the whole file whatever the Range header asks. */
  ignoreRange: boolean
  /**
   * Milliseconds to wait before answering each request, as a slow network
   * would. An abort during the wait rejects the request at once.
   */
  delay: number
}

/**
 * Serves the files under `root` for any URL whose path maps under it,
 * whatever the origin: `http://fixtures.test/gazetteer/collection.json` is
 * `<root>/gazetteer/collection.json`. Honours `Range: bytes=a-b`, `bytes=a-`
 * and `bytes=-n`, answering 206 with `Content-Range: bytes a-b/total`.
 */
export function fileFetch(root: string): FileFetch {
  const base = resolve(root)
  const sizes = new Map<string, { total: number; times: number }>()
  const statuses = new Map<string, number>()

  const serve = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    serve.requests++
    const request = input instanceof Request ? input : undefined
    const url = request ? request.url : String(input)
    const headers = new Headers(request?.headers)
    new Headers(init?.headers).forEach((value, name) => headers.set(name, value))
    const signal = init?.signal ?? request?.signal
    const range = headers.get('Range')
    const record: RequestRecord = { url, range, status: 0, bytes: 0, signal, cache: init?.cache }
    serve.log.push(record)

    const checkAbort = () => {
      if (!signal?.aborted) return
      record.aborted = true
      throw signal.reason
    }
    checkAbort()
    if (serve.delay > 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, serve.delay)
        signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer)
            record.aborted = true
            reject(signal.reason)
          },
          { once: true },
        )
      })
    }
    const relative = decodeURIComponent(new URL(url).pathname).replace(/^\/+/, '')
    const path = resolve(base, relative)
    const status = statuses.get(relative)
    if (status !== undefined) {
      record.status = status
      return new Response(null, { status })
    }
    let size: number
    try {
      if (!path.startsWith(base + sep)) throw new Error('outside the root')
      const facts = await stat(path)
      if (!facts.isFile()) throw new Error('not a file')
      size = facts.size
    } catch {
      record.status = 404
      return new Response('Not found', { status: 404 })
    }
    checkAbort()

    const override = sizes.get(relative)
    let total = size
    if (override && override.times > 0) {
      override.times--
      total = override.total
    }

    if (range === null || serve.ignoreRange) {
      const body = new Uint8Array(await readFile(path))
      record.status = 200
      record.bytes = body.length
      return new Response(body, { status: 200, headers: { 'Content-Length': String(body.length) } })
    }
    const match = /^bytes=(\d*)-(\d*)$/.exec(range)
    let start: number
    let end: number // inclusive
    if (match && match[1] === '' && match[2] !== '') {
      start = Math.max(0, size - Number(match[2]))
      end = size - 1
    } else if (match && match[1] !== '') {
      start = Number(match[1])
      end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1)
    } else {
      start = Number.NaN
      end = Number.NaN
    }
    if (!(start <= end) || start >= size) {
      record.status = 416
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } })
    }
    // Only the bytes asked are read, so a file of hundreds of MB can be served.
    const slice = await readRange(path, start, end + 1)
    checkAbort()
    record.status = 206
    record.bytes = slice.length
    return new Response(slice, {
      status: 206,
      headers: {
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Content-Length': String(slice.length),
      },
    })
  }

  serve.requests = 0
  serve.log = [] as RequestRecord[]
  serve.reportSize = (path: string, total: number, times = Infinity) => {
    sizes.set(path.replace(/^\/+/, ''), { total, times })
  }
  serve.respond = (path: string, status: number) => {
    statuses.set(path.replace(/^\/+/, ''), status)
  }
  serve.ignoreRange = false
  serve.delay = 0
  return serve
}

async function readRange(
  path: string,
  start: number,
  end: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const file = await open(path, 'r')
  try {
    const bytes = new Uint8Array(end - start)
    let read = 0
    while (read < bytes.length) {
      const { bytesRead } = await file.read(bytes, read, bytes.length - read, start + read)
      if (bytesRead === 0) break
      read += bytesRead
    }
    return bytes.subarray(0, read)
  } finally {
    await file.close()
  }
}
