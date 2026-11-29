// Reads the Parquet assets of a geocoding index with HTTP range requests,
// through hyparquet. Only the footer and the row groups or pages a search
// needs are fetched. Fetched row groups stay in memory, as do the rows a
// filter matched and the page-index bytes held for a set of row groups. A
// footer, row group or filter read is fetched once even when several calls
// ask for it at the same time, and the fetch goes on while one of them still
// waits (see SharedRead).

import { decompress as decompressZstd } from 'fzstd'
import { parquetMetadataAsync, parquetReadObjects } from 'hyparquet'
import type {
  AsyncBuffer,
  Compressors,
  FileMetaData,
  ParquetQueryFilter,
  ParquetRow,
  Statistics,
} from 'hyparquet'
import { joinOrStart, SharedRead } from './shared.js'
import { loadCollection, type Collection, type IndexAsset } from './stac.js'

type Fetch = typeof globalThis.fetch

export type { ParquetRow }

/** A min or max of the row-group statistics: string, number, bigint, boolean, Date or bytes. */
export type StatisticValue = NonNullable<Statistics['min_value']>

/**
 * The index files are written with zstd, and hyparquet reads snappy and
 * uncompressed pages itself, so zstd is the only decoder added. The other
 * codecs (gzip, brotli, lz4) are left out to keep them out of a browser
 * bundle; a file that uses one fails to read. fzstd gets no output buffer:
 * version 0.1.1 writes each frame from the start of a buffer it is given,
 * which breaks a page of several frames.
 */
export const compressors: Compressors = {
  ZSTD: (input) => decompressZstd(input),
}

/** The footer read when the collection does not give its length; hyparquet's default. */
const DEFAULT_FOOTER_FETCH = 512 * 1024

/**
 * The files changed on the server after the collection was read: a range
 * response gave a size other than the collection's `file:size`, or the file
 * is gone (404 or 410), as the files of a release are once a later one is out.
 */
export class StaleIndexError extends Error {
  readonly url: string
  /** The collection's `file:size`, when the sizes differ. */
  readonly expected?: number
  /** The size the server gave, when the sizes differ. */
  readonly actual?: number
  /** 404 or 410, when the file is gone. */
  readonly status?: number

  constructor(url: string, found: { expected?: number; actual?: number; status?: number }) {
    super(
      found.status !== undefined
        ? `${url} answered ${found.status}: the index changed`
        : `${url} is ${found.actual} bytes, the collection says ${found.expected}: the index changed`,
    )
    this.name = 'StaleIndexError'
    this.url = url
    this.expected = found.expected
    this.actual = found.actual
    this.status = found.status
  }
}

export interface ReadOptions {
  /** The columns to read; all of them when omitted. */
  columns?: string[]
  signal?: AbortSignal
}

export interface ParquetAsset {
  readonly asset: IndexAsset
  readonly metadata: FileMetaData
  /**
   * The row groups whose statistics on `column` satisfy `predicate`, in file
   * order. A group without statistics on the column is kept, since it may
   * hold a match. Strings come as strings, int64 as bigint.
   */
  groupsWhere(
    column: string,
    predicate: (min: StatisticValue, max: StatisticValue) => boolean,
  ): number[]
  /**
   * The rows of `groups`, in file order whatever the order asked. A group
   * read once is answered from memory afterwards, so its rows can carry more
   * columns than asked. A group another call is fetching is waited for, not
   * fetched again; an aborted call rejects at once and the fetch goes on for
   * the others. int64 columns come as bigint. The rows are the cache's own
   * objects and are frozen, struct values such as `bbox` included: copy a
   * row to change it.
   */
  readRows(groups: readonly number[], options?: ReadOptions): Promise<Readonly<ParquetRow>[]>
  /**
   * The rows that match `filter`, in file order, read page by page: hyparquet
   * keeps the row groups whose statistics allow a match, then the pages whose
   * column index does, and fetches only those pages of the columns asked,
   * plus their dictionary pages. A file without a page index reads whole
   * column chunks of those groups instead. Rows are matched with strict
   * equality, so int64 values in the filter must be bigint. The rows are kept
   * per filter, not per group, and shared as readRows shares groups: calls
   * with the same filter make one read, and an aborted call rejects at once
   * while the read goes on for the others. Rows are frozen; the array is the
   * caller's. Page-index bytes held by preparePageIndex come from memory.
   */
  readWhere(filter: ParquetQueryFilter, options?: ReadOptions): Promise<Readonly<ParquetRow>[]>
  /**
   * Fetches the column-index and offset-index bytes of `groups` and keeps
   * them as long as the asset, so that readWhere on those groups fetches only
   * data pages. Adjacent bytes go in one request: with the layout pyarrow
   * writes, every column index and then every offset index, a run of adjacent
   * groups costs two requests. Bytes held or being fetched are not fetched
   * again, and a fetch under way is shared as readRows shares groups. A group
   * without a page index adds nothing.
   */
  preparePageIndex(groups: readonly number[], options?: { signal?: AbortSignal }): Promise<void>
}

/**
 * Reads the footer of a Parquet asset, in one request when the collection
 * gives its length. The footer request carries `signal`; IndexReader.open
 * shares the read between callers instead.
 */
export async function openParquetAsset(
  asset: IndexAsset,
  fetch: Fetch = globalThis.fetch,
  { signal }: { signal?: AbortSignal } = {},
): Promise<ParquetAsset> {
  const file = await readFooter(asset, fetch, signal)
  signal?.throwIfAborted()
  return file
}

async function readFooter(
  asset: IndexAsset,
  fetch: Fetch,
  signal: AbortSignal | undefined,
): Promise<ParquetAsset> {
  const footerFetch = asset.footerBytes !== undefined ? asset.footerBytes + 8 : DEFAULT_FOOTER_FETCH
  const ranges = rangeReader(fetch, asset)
  let size: number
  let metadata: FileMetaData
  if (asset.size !== undefined) {
    size = asset.size
    metadata = await parquetMetadataAsync(ranges.buffer(size, signal), {
      initialFetchSize: footerFetch,
    })
  } else {
    // Without a size, a suffix range brings the footer and, in Content-Range, the size.
    const tail = await ranges.tail(footerFetch, signal)
    size = tail.total
    const file = ranges.buffer(size, signal)
    metadata = await parquetMetadataAsync(
      {
        byteLength: size,
        slice: (start, end = size) =>
          start >= tail.start
            ? tail.body.slice(start - tail.start, end - tail.start)
            : file.slice(start, end),
      },
      { initialFetchSize: footerFetch },
    )
  }
  return parquetAsset(asset, metadata, ranges, size)
}

/** Rows kept in memory under a row group or a filter, with the columns read. */
interface CachedRows {
  /** The columns read, or null for all of them. */
  columns: Set<string> | null
  rows: ParquetRow[]
}

/** Rows being fetched, and the columns they ask for (null for all). */
interface LoadingRows {
  read: SharedRead<CachedRows>
  columns: Set<string> | null
}

/**
 * Rows read once per key and kept, for row groups or for filters. A load
 * joins the read under way for its key when that read asks for the columns,
 * or starts a new one with those columns and the ones already held, so the
 * cache only grows. What arrives is cached even when every caller has gone,
 * so the next keystroke finds it.
 */
function rowCache<K>() {
  const cache = new Map<K, CachedRows>()
  const loading = new Map<K, LoadingRows>()
  return {
    /** The rows of `key` when they are in memory with at least `columns`. */
    cached(key: K, columns: string[] | undefined): CachedRows | undefined {
      const held = cache.get(key)
      return covers(held, columns) ? held : undefined
    },

    load(
      key: K,
      columns: string[] | undefined,
      signal: AbortSignal | undefined,
      read: (columns: string[] | undefined, signal: AbortSignal) => Promise<ParquetRow[]>,
    ): Promise<CachedRows> {
      const held = loading.get(key)
      if (held?.read.joinable && hasColumns(held.columns, columns)) return held.read.join(signal)
      const asked = union(columns, cache.get(key)?.columns)
      const shared = new SharedRead(async (own) => {
        const rows = (await read(asked, own)).map(freeze)
        const merged = merge(cache.get(key), { columns: asked ? new Set(asked) : null, rows })
        cache.set(key, merged)
        return merged
      })
      const entry: LoadingRows = { read: shared, columns: asked ? new Set(asked) : null }
      const done = () => {
        if (loading.get(key) === entry) loading.delete(key)
      }
      shared.promise.then(done, done)
      loading.set(key, entry)
      return shared.join(signal)
    },
  }
}

function parquetAsset(
  asset: IndexAsset,
  metadata: FileMetaData,
  ranges: RangeReader,
  size: number,
): ParquetAsset {
  const groupStarts: number[] = []
  let rows = 0
  for (const group of metadata.row_groups) {
    groupStarts.push(rows)
    rows += Number(group.num_rows)
  }
  const byGroup = rowCache<number>()
  const byFilter = rowCache<string>()

  const readGroup = (group: number) => (columns: string[] | undefined, signal: AbortSignal) => {
    const rowStart = groupStarts[group]!
    return parquetReadObjects({
      file: ranges.buffer(size, signal),
      metadata,
      rowStart,
      rowEnd: rowStart + Number(metadata.row_groups[group]!.num_rows),
      columns,
      compressors,
    })
  }

  const readFiltered =
    (filter: ParquetQueryFilter) => (columns: string[] | undefined, signal: AbortSignal) =>
      parquetReadObjects({
        file: ranges.buffer(size, signal),
        metadata,
        columns,
        compressors,
        filter,
        usePageIndex: true,
      })

  const checkGroups = (wanted: readonly number[]) => {
    for (const g of wanted) {
      if (!Number.isInteger(g) || g < 0 || g >= metadata.row_groups.length) {
        throw new RangeError(`${asset.url} has no row group ${g}`)
      }
    }
  }

  return {
    asset,
    metadata,

    groupsWhere(column, predicate) {
      const first = metadata.row_groups[0]
      if (!first) return []
      const index = first.columns.findIndex(
        (chunk) => chunk.meta_data?.path_in_schema.join('.') === column,
      )
      if (index < 0) throw new Error(`${asset.url} has no column ${column}`)
      const groups: number[] = []
      metadata.row_groups.forEach((group, g) => {
        const statistics = group.columns[index]?.meta_data?.statistics
        const min = statistics?.min_value ?? statistics?.min
        const max = statistics?.max_value ?? statistics?.max
        if (min === undefined || max === undefined || predicate(min, max)) groups.push(g)
      })
      return groups
    },

    async readRows(groups, { columns, signal } = {}) {
      signal?.throwIfAborted()
      const wanted = [...new Set(groups)].sort((a, b) => a - b)
      checkGroups(wanted)
      // Every group is waited for, so that a failure in one does not leave
      // the others' fetches unawaited. Groups that arrive are cached even
      // when this call fails or is aborted.
      const settled = await Promise.allSettled(
        wanted.map(
          (g) => byGroup.cached(g, columns) ?? byGroup.load(g, columns, signal, readGroup(g)),
        ),
      )
      signal?.throwIfAborted()
      const read: CachedRows[] = []
      for (const result of settled) {
        if (result.status === 'rejected') throw result.reason
        read.push(result.value)
      }
      return read.flatMap((entry) => entry.rows)
    },

    async readWhere(filter, { columns, signal } = {}) {
      signal?.throwIfAborted()
      const key = filterKey(filter)
      const entry =
        byFilter.cached(key, columns) ??
        (await byFilter.load(key, columns, signal, readFiltered(filter)))
      signal?.throwIfAborted()
      return entry.rows.slice()
    },

    async preparePageIndex(groups, { signal } = {}) {
      signal?.throwIfAborted()
      const wanted = [...new Set(groups)].sort((a, b) => a - b)
      checkGroups(wanted)
      await ranges.hold(pageIndexSpans(metadata, wanted), signal)
    },
  }
}

/** A key for a filter: the same for equal filters, with bigint told apart from text. */
function filterKey(filter: ParquetQueryFilter): string {
  return JSON.stringify(filter, (_, value: unknown) =>
    typeof value === 'bigint' ? { bigint: String(value) } : value,
  )
}

/**
 * The byte spans of the column indexes and offset indexes of `groups`, with
 * adjacent indexes merged into one span.
 */
function pageIndexSpans(metadata: FileMetaData, groups: readonly number[]): Span[] {
  const spans: Span[] = []
  for (const g of groups) {
    for (const chunk of metadata.row_groups[g]!.columns) {
      if (chunk.column_index_offset !== undefined && chunk.column_index_length) {
        const start = Number(chunk.column_index_offset)
        spans.push([start, start + chunk.column_index_length])
      }
      if (chunk.offset_index_offset !== undefined && chunk.offset_index_length) {
        const start = Number(chunk.offset_index_offset)
        spans.push([start, start + chunk.offset_index_length])
      }
    }
  }
  spans.sort((a, b) => a[0] - b[0])
  const merged: Span[] = []
  for (const [start, end] of spans) {
    const last = merged.at(-1)
    if (last && start <= last[1]) last[1] = Math.max(last[1], end)
    else merged.push([start, end])
  }
  return merged
}

function covers(cached: CachedRows | undefined, columns: string[] | undefined): boolean {
  return cached !== undefined && hasColumns(cached.columns, columns)
}

/** Whether `held` (null for all columns) includes every one of `columns` (all when undefined). */
function hasColumns(held: Set<string> | null, columns: string[] | undefined): boolean {
  if (held === null) return true
  return columns !== undefined && columns.every((c) => held.has(c))
}

/** The columns to fetch for a key: those asked plus those already held, so the cache only grows. */
function union(columns: string[] | undefined, held: Set<string> | null | undefined) {
  if (columns === undefined) return undefined
  return [...new Set([...columns, ...(held ?? [])])]
}

/**
 * Two reads of the same key with different columns can end in either order:
 * keep both. They give the same rows in the same order, whole groups or the
 * rows one filter matches.
 */
function merge(old: CachedRows | undefined, fresh: CachedRows): CachedRows {
  if (!old || covers(fresh, old.columns === null ? undefined : [...old.columns])) return fresh
  return {
    columns: fresh.columns && old.columns ? new Set([...old.columns, ...fresh.columns]) : null,
    rows: fresh.rows.map((row, i) => freeze({ ...old.rows[i], ...row })),
  }
}

/** Freezes a row and its struct values, the objects a caller could change. */
function freeze(row: ParquetRow): ParquetRow {
  for (const value of Object.values(row)) {
    // Typed arrays with elements cannot be frozen; only plain objects and arrays are.
    if (Array.isArray(value) || Object.getPrototypeOf(value ?? 0) === Object.prototype) {
      Object.freeze(value)
    }
  }
  return Object.freeze(row)
}

/** A byte range `[start, end)` of a file. */
type Span = [number, number]

interface RangeReader {
  /**
   * An AsyncBuffer over the file whose requests carry `signal`. A slice that
   * held bytes cover is answered from them.
   */
  buffer(size: number, signal: AbortSignal | undefined): AsyncBuffer
  /** The last `length` bytes and the file size, for a file of unknown size. */
  tail(
    length: number,
    signal: AbortSignal | undefined,
  ): Promise<{ body: ArrayBuffer; start: number; total: number }>
  /**
   * Fetches the parts of `spans` not yet held or being fetched, one request
   * each, and keeps them as long as the reader. Resolves when all of `spans`
   * is in memory. A fetch under way is shared: an aborted caller rejects at
   * once, and the fetch is aborted once every caller has aborted.
   */
  hold(spans: readonly Span[], signal: AbortSignal | undefined): Promise<void>
}

/** Bytes held in memory, or being fetched to be held. */
interface Held {
  start: number
  end: number
  read: SharedRead<ArrayBuffer>
}

function rangeReader(fetch: Fetch, asset: IndexAsset): RangeReader {
  // What the reader takes the size to be: the collection's, or the first one seen.
  let expected = asset.size
  const held: Held[] = []

  const get = async (range: string, signal: AbortSignal | undefined) => {
    const response = await fetch(asset.url, { headers: { Range: range }, signal })
    // Content-Range is "bytes a-b/total", or "bytes */total" on a 416. A
    // cross-origin server must expose it for this check to happen.
    const total = /\/(\d+)$/.exec(response.headers.get('Content-Range') ?? '')
    const actual = total ? Number(total[1]) : undefined
    if (expected !== undefined && actual !== undefined && actual !== expected) {
      throw new StaleIndexError(asset.url, { expected, actual })
    }
    // Each release has its own folder, so a later release removes this one.
    if (response.status === 404 || response.status === 410) {
      throw new StaleIndexError(asset.url, { status: response.status })
    }
    // A 200 means the server ignored Range. Reading on would download the
    // whole file for every slice, hundreds of MB for the national access points.
    if (response.status === 200) {
      void response.body?.cancel().catch(() => {})
      throw new Error(`the server ignored the Range request for ${asset.url}`)
    }
    if (response.status !== 206) {
      throw new Error(`${asset.url}: HTTP ${response.status} for ${range}`)
    }
    return { body: await response.arrayBuffer(), total: actual }
  }

  const getSlice = async (start: number, end: number, signal: AbortSignal | undefined) => {
    const { body } = await get(`bytes=${start}-${end - 1}`, signal)
    if (body.byteLength !== end - start) {
      throw new Error(`${asset.url}: asked for ${end - start} bytes, got ${body.byteLength}`)
    }
    return body
  }

  /** The held entries that together cover `[start, end)`, in order, or undefined. */
  const covering = (start: number, end: number): Held[] | undefined => {
    const found: Held[] = []
    for (let at = start; at < end;) {
      const next = held.find((h) => h.read.joinable && h.start <= at && at < h.end)
      if (!next) return undefined
      found.push(next)
      at = next.end
    }
    return found
  }

  /** The parts of `[start, end)` that no held entry covers. */
  const gaps = (start: number, end: number): Span[] => {
    const parts: Span[] = []
    let at = start
    const overlapping = held
      .filter((h) => h.read.joinable && h.start < end && start < h.end)
      .sort((a, b) => a.start - b.start)
    for (const h of overlapping) {
      if (h.start > at) parts.push([at, h.start])
      at = Math.max(at, h.end)
    }
    if (at < end) parts.push([at, end])
    return parts
  }

  const fromHeld = async (
    entries: Held[],
    start: number,
    end: number,
    signal: AbortSignal | undefined,
  ): Promise<ArrayBuffer> => {
    const bodies = await Promise.all(entries.map((h) => h.read.join(signal)))
    if (entries.length === 1) {
      return bodies[0]!.slice(start - entries[0]!.start, end - entries[0]!.start)
    }
    const out = new Uint8Array(end - start)
    entries.forEach((h, i) => {
      const from = Math.max(start, h.start)
      const to = Math.min(end, h.end)
      out.set(new Uint8Array(bodies[i]!, from - h.start, to - from), from - start)
    })
    return out.buffer
  }

  return {
    buffer: (size, signal) => {
      // A page read can ask for the same bytes twice: hyparquet fetches a
      // column's dictionary page again for each run of pages in a row group.
      const asked = new Map<string, Promise<ArrayBuffer>>()
      return {
        byteLength: size,
        slice(start, end = size) {
          if (end <= start) return new ArrayBuffer(0)
          const key = `${start}-${end}`
          let bytes = asked.get(key)
          if (!bytes) {
            const entries = covering(start, end)
            bytes = entries ? fromHeld(entries, start, end, signal) : getSlice(start, end, signal)
            asked.set(key, bytes)
          }
          return bytes
        },
      }
    },

    async tail(length, signal) {
      const { body, total } = await get(`bytes=-${length}`, signal)
      if (total === undefined) {
        throw new Error(`${asset.url}: no file:size in the collection and no Content-Range`)
      }
      expected ??= total
      return { body, start: total - body.byteLength, total }
    },

    async hold(spans, signal) {
      const wanted = new Set<Held>()
      for (const [start, end] of spans) {
        if (end <= start) continue
        for (const [from, to] of gaps(start, end)) {
          const read = new SharedRead((shared) => getSlice(from, to, shared))
          const entry: Held = { start: from, end: to, read }
          held.push(entry)
          // A fetch that fails or is given up is forgotten: the next caller fetches again.
          read.promise.catch(() => {
            const at = held.indexOf(entry)
            if (at >= 0) held.splice(at, 1)
          })
        }
        for (const entry of covering(start, end)!) wanted.add(entry)
      }
      await Promise.all([...wanted].map((entry) => entry.read.join(signal)))
    },
  }
}

export interface IndexReader {
  /** The collection as last loaded. */
  readonly collection: Collection
  /**
   * The first asset with role `which`, or the first `which` accepts, with its
   * footer read. Each asset is opened once per load of the collection, so its
   * row groups are fetched once, and calls that open it at the same time
   * share one footer read.
   */
  open(
    which: string | ((asset: IndexAsset) => boolean),
    options?: { signal?: AbortSignal },
  ): Promise<ParquetAsset>
  /**
   * Runs `task`. If it fails with StaleIndexError, the files changed on the
   * server: the collection is loaded again, once, and `task` runs again. A
   * second StaleIndexError is passed on. `task` must open its assets with
   * `open` inside, so that the second run reads the new files.
   */
  run<T>(task: () => Promise<T>, options?: { signal?: AbortSignal }): Promise<T>
  /**
   * Starts `task` and does not wait for it, for a read that saves a later
   * call a round trip. No call waits for it and its failure is ignored. Its
   * signal is aborted when the collection is loaded again, since what it
   * reads then belongs to files that were replaced; `task` passes it to its
   * reads so that callers' aborts leave them running.
   */
  prefetch(task: (signal: AbortSignal) => Promise<unknown>): void
}

/** Loads a collection and opens its assets on demand, reloading it when its files change. */
export async function openIndex(
  url: string,
  fetch: Fetch = globalThis.fetch,
  { signal }: { signal?: AbortSignal } = {},
): Promise<IndexReader> {
  let collection = await loadCollection(url, fetch, { signal })
  let opened = new Map<string, ParquetAsset>()
  let opening = new Map<string, SharedRead<ParquetAsset>>()
  let generation = 0
  // Aborted on a reload, to abandon the prefetches of the files it replaces.
  let lifetime = new AbortController()

  const reload = async (seen: number, signal: AbortSignal | undefined) => {
    const fresh = await loadCollection(url, fetch, { signal, reload: true })
    // Another run may have reloaded while this one waited; keep its result.
    if (generation !== seen) return
    collection = fresh
    opened = new Map()
    opening = new Map()
    generation++
    lifetime.abort()
    lifetime = new AbortController()
  }

  return {
    get collection() {
      return collection
    },

    async open(which, { signal } = {}) {
      const current = collection
      const assets = opened
      const reads = opening
      const asset =
        typeof which === 'string' ? current.assets(which)[0] : current.assets().find(which)
      if (!asset) {
        const wanted = typeof which === 'string' ? `with role ${which}` : 'that matches'
        throw new Error(`${current.url} has no asset ${wanted}`)
      }
      signal?.throwIfAborted()
      const cached = assets.get(asset.key)
      if (cached) return cached
      const read = async (shared: AbortSignal) => {
        const file = await readFooter(asset, fetch, shared)
        // Kept even when every caller has gone, for the next call.
        if (!assets.has(asset.key)) assets.set(asset.key, file)
        return assets.get(asset.key)!
      }
      return joinOrStart(reads, asset.key, read, signal)
    },

    async run(task, { signal } = {}) {
      const seen = generation
      try {
        return await task()
      } catch (error) {
        if (!(error instanceof StaleIndexError)) throw error
        if (generation === seen) await reload(seen, signal)
        return await task()
      }
    },

    prefetch(task) {
      task(lifetime.signal).catch(() => {})
    },
  }
}
