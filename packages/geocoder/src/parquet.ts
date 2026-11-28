// Reads the Parquet assets of a geocoding index with HTTP range requests,
// through hyparquet. Only the footer and the row groups a search needs are
// fetched, and every fetched row group stays in memory. A footer or row group
// is fetched once even when several calls ask for it at the same time, and
// the fetch goes on while one of them still waits (see SharedRead).

import { decompress as decompressZstd } from 'fzstd'
import { parquetMetadataAsync, parquetReadObjects } from 'hyparquet'
import type { AsyncBuffer, Compressors, FileMetaData, ParquetRow, Statistics } from 'hyparquet'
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

interface CachedGroup {
  /** The columns read, or null for all of them. */
  columns: Set<string> | null
  rows: ParquetRow[]
}

/** A row group being fetched, and the columns it asks for (null for all). */
interface LoadingGroup {
  read: SharedRead<CachedGroup>
  columns: Set<string> | null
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
  const cache = new Map<number, CachedGroup>()
  const loading = new Map<number, LoadingGroup>()

  const readGroup = async (
    group: number,
    columns: string[] | undefined,
    signal: AbortSignal | undefined,
  ): Promise<CachedGroup> => {
    const rowStart = groupStarts[group]!
    const rows = await parquetReadObjects({
      file: ranges.buffer(size, signal),
      metadata,
      rowStart,
      rowEnd: rowStart + Number(metadata.row_groups[group]!.num_rows),
      columns,
      compressors,
    })
    return { columns: columns ? new Set(columns) : null, rows: rows.map(freeze) }
  }

  /**
   * The group with at least `columns`, from the fetch under way when it asks
   * for them, or from a new one. What arrives is cached even when every
   * caller has gone, so the next keystroke finds it.
   */
  const loadGroup = (
    group: number,
    columns: string[] | undefined,
    signal: AbortSignal | undefined,
  ): Promise<CachedGroup> => {
    const held = loading.get(group)
    if (held?.read.joinable && hasColumns(held.columns, columns)) return held.read.join(signal)
    const asked = union(columns, cache.get(group)?.columns)
    const read = new SharedRead(async (shared) => {
      const merged = merge(cache.get(group), await readGroup(group, asked, shared))
      cache.set(group, merged)
      return merged
    })
    const entry: LoadingGroup = { read, columns: asked ? new Set(asked) : null }
    const done = () => {
      if (loading.get(group) === entry) loading.delete(group)
    }
    read.promise.then(done, done)
    loading.set(group, entry)
    return read.join(signal)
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
      for (const g of wanted) {
        if (!Number.isInteger(g) || g < 0 || g >= metadata.row_groups.length) {
          throw new RangeError(`${asset.url} has no row group ${g}`)
        }
      }
      // Every group is waited for, so that a failure in one does not leave
      // the others' fetches unawaited. Groups that arrive are cached by
      // loadGroup even when this call fails or is aborted.
      const settled = await Promise.allSettled(
        wanted.map((g) => {
          const cached = cache.get(g)
          return covers(cached, columns) ? cached! : loadGroup(g, columns, signal)
        }),
      )
      signal?.throwIfAborted()
      const read: CachedGroup[] = []
      for (const result of settled) {
        if (result.status === 'rejected') throw result.reason
        read.push(result.value)
      }
      return read.flatMap((entry) => entry.rows)
    },
  }
}

function covers(cached: CachedGroup | undefined, columns: string[] | undefined): boolean {
  return cached !== undefined && hasColumns(cached.columns, columns)
}

/** Whether `held` (null for all columns) includes every one of `columns` (all when undefined). */
function hasColumns(held: Set<string> | null, columns: string[] | undefined): boolean {
  if (held === null) return true
  return columns !== undefined && columns.every((c) => held.has(c))
}

/** The columns to fetch for a group: those asked plus those already held, so the cache only grows. */
function union(columns: string[] | undefined, held: Set<string> | null | undefined) {
  if (columns === undefined) return undefined
  return [...new Set([...columns, ...(held ?? [])])]
}

/** Two reads of the same group with different columns can end in either order: keep both. */
function merge(old: CachedGroup | undefined, fresh: CachedGroup): CachedGroup {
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

interface RangeReader {
  /** An AsyncBuffer over the file whose requests carry `signal`. */
  buffer(size: number, signal: AbortSignal | undefined): AsyncBuffer
  /** The last `length` bytes and the file size, for a file of unknown size. */
  tail(
    length: number,
    signal: AbortSignal | undefined,
  ): Promise<{ body: ArrayBuffer; start: number; total: number }>
}

function rangeReader(fetch: Fetch, asset: IndexAsset): RangeReader {
  // What the reader takes the size to be: the collection's, or the first one seen.
  let expected = asset.size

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

  return {
    buffer: (size, signal) => ({
      byteLength: size,
      async slice(start, end = size) {
        if (end <= start) return new ArrayBuffer(0)
        const { body } = await get(`bytes=${start}-${end - 1}`, signal)
        if (body.byteLength !== end - start) {
          throw new Error(`${asset.url}: asked for ${end - start} bytes, got ${body.byteLength}`)
        }
        return body
      },
    }),

    async tail(length, signal) {
      const { body, total } = await get(`bytes=-${length}`, signal)
      if (total === undefined) {
        throw new Error(`${asset.url}: no file:size in the collection and no Content-Range`)
      }
      expected ??= total
      return { body, start: total - body.byteLength, total }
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

  const reload = async (seen: number, signal: AbortSignal | undefined) => {
    const fresh = await loadCollection(url, fetch, { signal, reload: true })
    // Another run may have reloaded while this one waited; keep its result.
    if (generation !== seen) return
    collection = fresh
    opened = new Map()
    opening = new Map()
    generation++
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
  }
}
