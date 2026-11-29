import { readFileSync } from 'node:fs'
import { cp, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  compressors,
  openIndex,
  openParquetAsset,
  StaleIndexError,
  type ParquetAsset,
  type ParquetRow,
} from '../src/parquet'
import { loadCollection, type IndexAsset } from '../src/stac'
import { fileFetch } from './helpers/fileFetch'
import { fileLayout } from './helpers/layout'

const ROOT = fileURLToPath(new URL('./fixtures/data/', import.meta.url))
// The address index of Vacone alone: VIA SAN GIOVANNI ends one row group and starts the next.
const ONE_COMUNE_ROOT = fileURLToPath(new URL('./fixtures/vacone/', import.meta.url))
const ORIGIN = 'http://fixtures.test/'
const ADDRESSES = `${ORIGIN}indirizzi-index/collection.json`
const GAZETTEER = `${ORIGIN}gazetteer/collection.json`
const VIE_PATH = 'indirizzi-index/2026-11-02/vie.parquet'
const VIE = `${ORIGIN}${VIE_PATH}`
const CIVICI_PATH = 'indirizzi-index/2026-11-02/civici.parquet'
const CIVICI = `${ORIGIN}${CIVICI_PATH}`
const VACONE = '057072'
const SAN_GIOVANNI = 468312n

const stacOnDisk = (path: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/data/${path}`, import.meta.url), 'utf8'))
const addressCollection = stacOnDisk('indirizzi-index/collection.json')
const streetsStac = addressCollection.assets.streets
const gazetteerStac = stacOnDisk('gazetteer/collection.json').assets.index

const requestsTo = (fetch: ReturnType<typeof fileFetch>, url: string) =>
  fetch.log.filter((r) => r.url === url)

async function openStreets(fetch = fileFetch(ROOT)) {
  const collection = await loadCollection(ADDRESSES, fetch)
  const [asset] = collection.assets('address-streets')
  return { fetch, asset: asset!, file: await openParquetAsset(asset!, fetch) }
}

async function openPoints(root = ROOT, fetch = fileFetch(root)) {
  const collection = await loadCollection(ADDRESSES, fetch)
  const [asset] = collection.assets('address-points')
  const layout = fileLayout(readFileSync(join(root, CIVICI_PATH)))
  return { fetch, layout, file: await openParquetAsset(asset!, fetch) }
}

/** The filter of one street, or of several, as the address search builds it. */
const streetFilter = (code: string, ...ids: bigint[]) => ({
  codice_istat: { $eq: code },
  street_id: { $in: ids },
})

/** Every row of the file, read group by group. */
const allRows = (file: ParquetAsset) => file.readRows(file.metadata.row_groups.map((_, g) => g))

/** The streets whose rows lie in more than one row group, with how many rows each has. */
function streetsAcrossGroups(file: ParquetAsset, rows: readonly ParquetRow[]) {
  const groupOf: number[] = []
  file.metadata.row_groups.forEach((group, g) => {
    for (let i = 0; i < Number(group.num_rows); i++) groupOf.push(g)
  })
  const streets = new Map<string, { code: string; id: bigint; rows: number; groups: Set<number> }>()
  rows.forEach((row, i) => {
    const key = `${row.codice_istat}:${row.street_id}`
    const street = streets.get(key) ?? {
      code: row.codice_istat as string,
      id: row.street_id as bigint,
      rows: 0,
      groups: new Set<number>(),
    }
    street.rows++
    street.groups.add(groupOf[i]!)
    streets.set(key, street)
  })
  return [...streets.values()].filter((s) => s.groups.size > 1)
}

/** A copy of the fixture tree that a test can change. */
async function copyOfFixtures() {
  const root = await mkdtemp(join(tmpdir(), 'geocoder-fixtures-'))
  await cp(ROOT, root, { recursive: true })
  return root
}

/** Moves the address files to a new release folder and points the collection at it. */
async function publishRelease(root: string, from: string, to: string) {
  await rename(join(root, 'indirizzi-index', from), join(root, 'indirizzi-index', to))
  const path = join(root, 'indirizzi-index', 'collection.json')
  await writeFile(path, (await readFile(path, 'utf8')).replaceAll(`./${from}/`, `./${to}/`))
}

const vacone = (min: unknown, max: unknown) =>
  (min as string) <= VACONE && VACONE <= (max as string)

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** The requests that asked for the same bytes of the same file more than once. */
function repeated(fetch: ReturnType<typeof fileFetch>): string[] {
  const seen = new Map<string, number>()
  for (const r of fetch.log)
    seen.set(`${r.url} ${r.range}`, (seen.get(`${r.url} ${r.range}`) ?? 0) + 1)
  return [...seen].filter(([, n]) => n > 1).map(([key, n]) => `${key} x${n}`)
}

/** Once armed, the first response aborts `controller`; other requests start after that. */
function abortOnFirstResponse() {
  const files = fileFetch(ROOT)
  const controller = new AbortController()
  let armed = false
  let first = true
  const fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!armed) return files(input, init)
      if (!first) {
        await new Promise((resolve) => setTimeout(resolve, 10))
        return files(input, init)
      }
      first = false
      const response = await files(input, init)
      controller.abort()
      return response
    },
    { requests: 0, log: [], reportSize: files.reportSize },
  )
  return { files, fetch, controller, arm: () => (armed = true) }
}

describe('fileFetch', () => {
  it('answers a byte range with 206 and Content-Range, and counts requests', async () => {
    const fetch = fileFetch(ROOT)
    const response = await fetch(VIE, { headers: { Range: 'bytes=0-3' } })
    expect(response.status).toBe(206)
    expect(response.headers.get('Content-Range')).toBe(`bytes 0-3/${streetsStac['file:size']}`)
    expect(new TextDecoder().decode(await response.arrayBuffer())).toBe('PAR1')
    expect(fetch.requests).toBe(1)
  })

  it('answers a suffix range', async () => {
    const fetch = fileFetch(ROOT)
    const size = streetsStac['file:size']
    const response = await fetch(VIE, { headers: { Range: 'bytes=-4' } })
    expect(response.headers.get('Content-Range')).toBe(`bytes ${size - 4}-${size - 1}/${size}`)
    expect(new TextDecoder().decode(await response.arrayBuffer())).toBe('PAR1')
  })

  it('reports another total size when told to, for as many responses as asked', async () => {
    const fetch = fileFetch(ROOT)
    fetch.reportSize(VIE_PATH, 99, 1)
    const range = { headers: { Range: 'bytes=0-3' } }
    expect((await fetch(VIE, range)).headers.get('Content-Range')).toBe('bytes 0-3/99')
    expect((await fetch(VIE, range)).headers.get('Content-Range')).toBe(
      `bytes 0-3/${streetsStac['file:size']}`,
    )
  })

  it('waits before answering when told to, and rejects at once when aborted meanwhile', async () => {
    const fetch = fileFetch(ROOT)
    fetch.delay = 30
    const started = performance.now()
    await fetch(VIE, { headers: { Range: 'bytes=0-3' } })
    expect(performance.now() - started).toBeGreaterThanOrEqual(25)
    const controller = new AbortController()
    const pending = fetch(VIE, { headers: { Range: 'bytes=0-3' }, signal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toBe(controller.signal.reason)
    expect(fetch.log.at(-1)).toMatchObject({ aborted: true, status: 0 })
  })

  it('answers 404 outside the tree', async () => {
    const fetch = fileFetch(ROOT)
    expect((await fetch(`${ORIGIN}nope.json`)).status).toBe(404)
    expect((await fetch(`${ORIGIN}../package.json`)).status).toBe(404)
  })
})

describe('loadCollection', () => {
  it('finds the address assets by role and resolves their hrefs against the collection', async () => {
    const collection = await loadCollection(ADDRESSES, fileFetch(ROOT))
    expect(collection.url).toBe(ADDRESSES)
    const [streets, ...otherStreets] = collection.assets('address-streets')
    const [points, ...otherPoints] = collection.assets('address-points')
    expect(otherStreets).toEqual([])
    expect(otherPoints).toEqual([])
    expect(streets).toMatchObject({
      key: 'streets',
      url: VIE,
      size: streetsStac['file:size'],
      checksum: streetsStac['file:checksum'],
      rowCount: streetsStac['table:row_count'],
      rowGroups: streetsStac['address_index:row_groups'],
      rowGroupRows: streetsStac['address_index:row_group_rows'],
      footerBytes: streetsStac['address_index:footer_metadata_bytes'],
    })
    expect(points).toMatchObject({ key: 'access-points', url: CIVICI })
    expect(collection.assets('gazetteer-index')).toEqual([])
  })

  it('reads the gazetteer fields of the gazetteer asset', async () => {
    const collection = await loadCollection(GAZETTEER, fileFetch(ROOT))
    expect(collection.assets('gazetteer-index')[0]).toMatchObject({
      url: `${ORIGIN}gazetteer/2026-11-02/comuni.parquet`,
      footerBytes: gazetteerStac['gazetteer:footer_metadata_bytes'],
      rowGroups: gazetteerStac['gazetteer:row_groups'],
    })
  })

  it('rejects with the HTTP status when the collection is missing', async () => {
    await expect(loadCollection(`${ORIGIN}nope/collection.json`, fileFetch(ROOT))).rejects.toThrow(
      /404/,
    )
  })

  it('rejects with the AbortError when aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const loading = loadCollection(ADDRESSES, fileFetch(ROOT), { signal: controller.signal })
    await expect(loading).rejects.toBe(controller.signal.reason)
    await expect(loading).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('the gazetteer fixture', () => {
  it('has several row groups, and the prefix "sant" spans two adjacent ones', async () => {
    const fetch = fileFetch(ROOT)
    const [asset] = (await loadCollection(GAZETTEER, fetch)).assets('gazetteer-index')
    expect(asset!.rowGroups).toBeGreaterThan(1)
    const file = await openParquetAsset(asset!, fetch)
    expect(file.metadata.row_groups).toHaveLength(asset!.rowGroups!)

    const prefix = 'sant'
    const groups = file.groupsWhere('name_norm', (min, max) => {
      const [low, high] = [min as string, max as string]
      return high >= prefix && (low < prefix || low.startsWith(prefix))
    })
    expect(groups).toHaveLength(2)
    expect(groups[1]).toBe(groups[0]! + 1)
    const names = (await file.readRows(groups))
      .filter((r) => r.name_norm.startsWith(prefix))
      .map((r) => r.name)
    expect(names).toEqual(['Sant Ambrogio di Torino', "Sant'Ambrogio di Torino"])
  })
})

describe('openParquetAsset', () => {
  it('reads the footer with one request of exactly footer_metadata_bytes + 8 bytes', async () => {
    const { fetch, file } = await openStreets()
    const size = streetsStac['file:size']
    const tail = streetsStac['address_index:footer_metadata_bytes'] + 8
    expect(requestsTo(fetch, VIE)).toEqual([
      { url: VIE, range: `bytes=${size - tail}-${size - 1}`, status: 206, bytes: tail },
    ])
    expect(file.metadata.row_groups).toHaveLength(streetsStac['address_index:row_groups'])
  })

  it('finds the contiguous row groups of a comune from the statistics', async () => {
    const { file } = await openStreets()
    const groups = file.groupsWhere('codice_istat', vacone)
    expect(groups.length).toBeGreaterThan(1) // the fixture puts Vacone across groups
    groups.forEach((g, i) => i > 0 && expect(g).toBe(groups[i - 1]! + 1))

    const all = await file.readRows(file.metadata.row_groups.map((_, g) => g))
    const read = await file.readRows(groups)
    const inVacone = (rows: ParquetRow[]) => rows.filter((r) => r.codice_istat === VACONE)
    expect(inVacone(read)).toEqual(inVacone(all))
    expect(inVacone(all).map((r) => r.name)).toContain('VIA SAN GIOVANNI')
  })

  it('keeps a row group whose column has no statistics', async () => {
    const { file } = await openStreets()
    for (const group of file.metadata.row_groups) {
      for (const column of group.columns) delete column.meta_data?.statistics
    }
    expect(file.groupsWhere('codice_istat', () => false)).toHaveLength(
      file.metadata.row_groups.length,
    )
    expect(() => file.groupsWhere('nope', () => true)).toThrow(/nope/)
  })

  it('reads the rows of the requested groups, in file order, with the columns asked', async () => {
    const { file } = await openStreets()
    const groups = file.groupsWhere('codice_istat', vacone)
    const rows = await file.readRows([...groups].reverse(), {
      columns: ['codice_istat', 'name', 'street_id'],
    })
    const expected = groups.reduce((n, g) => n + Number(file.metadata.row_groups[g]!.num_rows), 0)
    expect(rows).toHaveLength(expected)
    const sanGiovanni = rows.find((r) => r.name === 'VIA SAN GIOVANNI' && r.codice_istat === VACONE)
    expect(sanGiovanni?.street_id).toBe(468312n)
    expect(Object.keys(sanGiovanni!).sort()).toEqual(['codice_istat', 'name', 'street_id'])
  })

  it('returns frozen rows, so a caller cannot change the cache', async () => {
    const { file } = await openStreets()
    const groups = file.groupsWhere('codice_istat', vacone)
    const [row] = await file.readRows(groups)
    expect(Object.isFrozen(row)).toBe(true)
    expect(Object.isFrozen(row!.bbox)).toBe(true)
    expect(() => {
      ;(row as Record<string, unknown>).label = 'VIA SAN GIOVANNI'
    }).toThrow(TypeError)
    const [again] = await file.readRows(groups)
    expect(again).toEqual(row)
    expect(again).not.toHaveProperty('label')

    // Rows merged from two reads with different columns are frozen too.
    const fresh = (await openStreets()).file
    await fresh.readRows(groups, { columns: ['name'] })
    const [merged] = await fresh.readRows(groups, { columns: ['name', 'bbox'] })
    expect(Object.isFrozen(merged)).toBe(true)
  })

  it('reads the same groups again from memory, with no request', async () => {
    const { fetch, file } = await openStreets()
    const groups = file.groupsWhere('codice_istat', vacone)
    const first = await file.readRows(groups, { columns: ['codice_istat', 'name'] })
    const before = fetch.requests
    const second = await file.readRows(groups, { columns: ['codice_istat', 'name'] })
    const fewer = await file.readRows(groups, { columns: ['name'] })
    expect(fetch.requests).toBe(before)
    expect(second).toEqual(first)
    expect(fewer.map((r) => r.name)).toEqual(first.map((r) => r.name))
  })

  it('fetches a cached group again only when more columns are asked', async () => {
    const { fetch, file } = await openStreets()
    const groups = file.groupsWhere('codice_istat', vacone)
    await file.readRows(groups, { columns: ['name'] })
    const before = fetch.requests
    const rows = await file.readRows(groups, { columns: ['name', 'bbox'] })
    expect(fetch.requests).toBeGreaterThan(before)
    expect(rows[0]!.bbox).toEqual({
      xmin: expect.any(Number),
      ymin: expect.any(Number),
      xmax: expect.any(Number),
      ymax: expect.any(Number),
    })
    const after = fetch.requests
    await file.readRows(groups, { columns: ['name', 'bbox'] })
    expect(fetch.requests).toBe(after)
  })

  it('rejects an aborted read with the AbortError, and caches nothing from it', async () => {
    const { fetch, file } = await openStreets()
    const groups = file.groupsWhere('codice_istat', vacone)
    // The abort must land before the bytes do.
    fetch.delay = 20
    const controller = new AbortController()
    const reading = file.readRows(groups, { signal: controller.signal })
    controller.abort()
    await expect(reading).rejects.toBe(controller.signal.reason)
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' })

    await sleep(30)
    fetch.delay = 0
    const before = fetch.requests
    await file.readRows(groups)
    expect(fetch.requests).toBeGreaterThan(before)
  })

  it('rejects a read aborted after its bytes arrived, and keeps them for the next call', async () => {
    const { files, fetch, controller, arm } = abortOnFirstResponse()
    const { file } = await openStreets(fetch)
    const [group] = file.groupsWhere('codice_istat', vacone)
    arm()
    const reading = file.readRows([group!], { signal: controller.signal })
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' })
    await expect(reading).rejects.toBe(controller.signal.reason)
    const before = files.requests
    expect((await file.readRows([group!])).length).toBeGreaterThan(0)
    expect(files.requests).toBe(before)
  })

  it('keeps the groups that arrived when an abort cancels the others', async () => {
    const { files, fetch, controller, arm } = abortOnFirstResponse()
    const { file } = await openStreets(fetch)
    const groups = file.groupsWhere('codice_istat', vacone)
    arm()
    const reading = file.readRows(groups, { signal: controller.signal })
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' })
    const before = files.requests
    await file.readRows(groups)
    expect(files.requests - before).toBeLessThan(groups.length)
  })

  it('rejects a read aborted before it starts, even when its groups are cached', async () => {
    const { file } = await openStreets()
    const groups = file.groupsWhere('codice_istat', vacone)
    await file.readRows(groups)
    const controller = new AbortController()
    controller.abort()
    await expect(file.readRows(groups, { signal: controller.signal })).rejects.toBe(
      controller.signal.reason,
    )
  })

  it('rejects an aborted open with the AbortError', async () => {
    const fetch = fileFetch(ROOT)
    const [asset] = (await loadCollection(ADDRESSES, fetch)).assets('address-streets')
    const controller = new AbortController()
    const opening = openParquetAsset(asset!, fetch, { signal: controller.signal })
    controller.abort()
    await expect(opening).rejects.toBe(controller.signal.reason)
  })

  it('rejects an open aborted after the footer arrived', async () => {
    const { fetch, controller, arm } = abortOnFirstResponse()
    const [asset] = (await loadCollection(ADDRESSES, fetch)).assets('address-streets')
    arm()
    const opening = openParquetAsset(asset!, fetch, { signal: controller.signal })
    await expect(opening).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('reads the footer with one suffix range when the asset has no size', async () => {
    const fetch = fileFetch(ROOT)
    const [asset] = (await loadCollection(ADDRESSES, fetch)).assets('address-streets')
    const unsized: IndexAsset = { ...asset!, size: undefined }
    const file = await openParquetAsset(unsized, fetch)
    const tail = streetsStac['address_index:footer_metadata_bytes'] + 8
    expect(requestsTo(fetch, VIE)).toEqual([
      { url: VIE, range: `bytes=-${tail}`, status: 206, bytes: tail },
    ])
    const rows = await file.readRows(file.groupsWhere('codice_istat', vacone))
    expect(rows.some((r) => r.codice_istat === VACONE)).toBe(true)
  })

  it('raises StaleIndexError when the footer response has another total size', async () => {
    const fetch = fileFetch(ROOT)
    const [asset] = (await loadCollection(ADDRESSES, fetch)).assets('address-streets')
    const size = streetsStac['file:size']
    fetch.reportSize(VIE_PATH, size + 10)
    const opening = openParquetAsset(asset!, fetch)
    await expect(opening).rejects.toBeInstanceOf(StaleIndexError)
    await expect(opening).rejects.toMatchObject({ url: VIE, expected: size, actual: size + 10 })
  })

  it('names the error StaleIndexError, as the README tells consumers to check', () => {
    const error = new StaleIndexError('https://example.org/f.parquet', { status: 404 })
    expect(error.name).toBe('StaleIndexError')
    expect(error.message).toContain('https://example.org/f.parquet')
    expect(error.message).toContain('404')
  })

  it.each([404, 410])('raises StaleIndexError when the file answers %i', async (status) => {
    const fetch = fileFetch(ROOT)
    const [asset] = (await loadCollection(ADDRESSES, fetch)).assets('address-streets')
    fetch.respond(VIE_PATH, status)
    const opening = openParquetAsset(asset!, fetch)
    await expect(opening).rejects.toBeInstanceOf(StaleIndexError)
    await expect(opening).rejects.toMatchObject({ url: VIE, status })
  })

  it('refuses a server that answers a Range request with the whole file', async () => {
    const ignored = new RegExp(`the server ignored the Range request for ${VIE}`)
    const fetch = fileFetch(ROOT)
    const collection = await loadCollection(ADDRESSES, fetch)
    const [asset] = collection.assets('address-streets')
    const file = await openParquetAsset(asset!, fetch)
    fetch.ignoreRange = true

    const opening = openParquetAsset(asset!, fetch)
    await expect(opening).rejects.toThrow(ignored)
    await expect(opening).rejects.not.toBeInstanceOf(StaleIndexError)
    await expect(openParquetAsset({ ...asset!, size: undefined }, fetch)).rejects.toThrow(ignored)
    await expect(file.readRows(file.groupsWhere('codice_istat', vacone))).rejects.toThrow(ignored)
  })

  it('raises a plain error for another failing status', async () => {
    const fetch = fileFetch(ROOT)
    const [asset] = (await loadCollection(ADDRESSES, fetch)).assets('address-streets')
    fetch.respond(VIE_PATH, 500)
    const opening = openParquetAsset(asset!, fetch)
    await expect(opening).rejects.toThrow(/HTTP 500/)
    await expect(opening).rejects.not.toBeInstanceOf(StaleIndexError)
  })

  it('raises StaleIndexError when a row group response has another total size', async () => {
    const { fetch, file } = await openStreets()
    fetch.reportSize(VIE_PATH, 1234)
    await expect(file.readRows(file.groupsWhere('codice_istat', vacone))).rejects.toBeInstanceOf(
      StaleIndexError,
    )
  })
})

describe('reads shared between callers', () => {
  it('lets a read join the one of an aborted call: one request, and the rows for the second', async () => {
    const { fetch, file } = await openStreets()
    const [group] = file.groupsWhere('codice_istat', vacone)
    fetch.delay = 20
    const before = fetch.requests
    const settled: string[] = []
    const first = new AbortController()
    const older = file.readRows([group!], { signal: first.signal })
    older.catch(() => settled.push('older'))
    first.abort()
    const newer = file.readRows([group!], { signal: new AbortController().signal })
    void newer.then(() => settled.push('newer'))
    await expect(older).rejects.toBe(first.signal.reason)
    expect((await newer).some((row) => row.codice_istat === VACONE)).toBe(true)
    // The aborted call rejected at once, before the bytes arrived.
    expect(settled).toEqual(['older', 'newer'])
    expect(fetch.requests - before).toBe(1)
    expect(fetch.log.at(-1)!.aborted).toBeUndefined()
  })

  it('aborts the shared request once every caller has aborted, and caches nothing', async () => {
    const { fetch, file } = await openStreets()
    const [group] = file.groupsWhere('codice_istat', vacone)
    fetch.delay = 50
    const [a, b] = [new AbortController(), new AbortController()]
    const logged = fetch.log.length
    const one = file.readRows([group!], { signal: a.signal })
    const two = file.readRows([group!], { signal: b.signal })
    await sleep(5)
    expect(fetch.log.length).toBe(logged + 1)
    const request = fetch.log.at(-1)!
    a.abort()
    await expect(one).rejects.toBe(a.signal.reason)
    await sleep(10)
    // Still wanted by the second caller.
    expect(request.signal!.aborted).toBe(false)
    b.abort()
    await expect(two).rejects.toBe(b.signal.reason)
    await sleep(10)
    expect(request.signal!.aborted).toBe(true)
    expect(request.aborted).toBe(true)
    fetch.delay = 0
    const before = fetch.requests
    await file.readRows([group!])
    expect(fetch.requests).toBe(before + 1)
  })

  it('makes each footer and row group request once over calls that each abort the previous', async () => {
    const fetch = fileFetch(ROOT)
    const index = await openIndex(ADDRESSES, fetch)
    fetch.delay = 15
    const count = (signal: AbortSignal) =>
      index.run(
        async () => {
          const streets = await index.open('address-streets', { signal })
          const rows = await streets.readRows(streets.groupsWhere('codice_istat', vacone), {
            signal,
          })
          const points = await index.open('address-points', { signal })
          await points.readRows(points.groupsWhere('codice_istat', vacone), { signal })
          return rows.filter((r) => r.codice_istat === VACONE).length
        },
        { signal },
      )
    const calls: Promise<number>[] = []
    let controller: AbortController | undefined
    for (let i = 0; i < 8; i++) {
      controller?.abort()
      controller = new AbortController()
      const call = count(controller.signal)
      // Seen as handled now; allSettled reads the outcome below.
      call.catch(() => {})
      calls.push(call)
      await sleep(5)
    }
    const results = await Promise.allSettled(calls)
    expect(results.slice(0, -1).every((r) => r.status === 'rejected')).toBe(true)
    expect(results.at(-1)).toMatchObject({ status: 'fulfilled', value: expect.any(Number) })
    expect((results.at(-1) as PromiseFulfilledResult<number>).value).toBeGreaterThan(0)
    expect(repeated(fetch)).toEqual([])
  })

  it('lets two simultaneous opens of an asset share one footer read', async () => {
    const fetch = fileFetch(ROOT)
    const index = await openIndex(ADDRESSES, fetch)
    fetch.delay = 10
    const [one, two] = await Promise.all([
      index.open('address-streets'),
      index.open('address-streets'),
    ])
    expect(one).toBe(two)
    expect(requestsTo(fetch, VIE)).toHaveLength(1)
  })

  it('lets an open join the footer read of an aborted one', async () => {
    const fetch = fileFetch(ROOT)
    const index = await openIndex(ADDRESSES, fetch)
    fetch.delay = 20
    const first = new AbortController()
    const older = index.open('address-streets', { signal: first.signal })
    first.abort()
    const newer = index.open('address-streets', { signal: new AbortController().signal })
    await expect(older).rejects.toBe(first.signal.reason)
    expect((await newer).asset.url).toBe(VIE)
    expect(requestsTo(fetch, VIE)).toHaveLength(1)
  })
})

describe('page reads', () => {
  it('reads each street across row groups as a full read of the file gives it (Review Focus 1)', async () => {
    const { file } = await openPoints()
    const all = await allRows(file)
    const across = streetsAcrossGroups(file, all)
    // 32 such streets in the fixture, one of 328 rows over 11 pages of two groups.
    expect(across.length).toBeGreaterThan(20)
    expect(across.some((s) => s.rows > 300 && s.groups.size === 2)).toBe(true)
    for (const { code, id } of across) {
      const expected = all.filter((r) => r.codice_istat === code && r.street_id === id)
      expect(await file.readWhere(streetFilter(code, id))).toEqual(expected)
    }
  })

  it('reads VIA SAN GIOVANNI from the end of one row group and the start of the next', async () => {
    const { file } = await openPoints(ONE_COMUNE_ROOT)
    const all = await allRows(file)
    const [street] = streetsAcrossGroups(file, all)
    expect(street).toMatchObject({ code: VACONE, id: SAN_GIOVANNI, rows: 53 })
    const expected = all.filter((r) => r.street_id === SAN_GIOVANNI)
    expect(await file.readWhere(streetFilter(VACONE, SAN_GIOVANNI))).toEqual(expected)
  })

  it('reads several streets at once, in file order, with the columns asked', async () => {
    const { file } = await openPoints()
    const all = await allRows(file)
    const ids = [468320n, 468301n, SAN_GIOVANNI]
    const expected = all
      .filter((r) => r.codice_istat === VACONE && ids.includes(r.street_id))
      .map((r) => ({ street_id: r.street_id, id: r.id, number: r.number }))
    expect(new Set(expected.map((r) => r.street_id)).size).toBe(3)
    const columns = ['street_id', 'id', 'number']
    expect(await file.readWhere(streetFilter(VACONE, ...ids), { columns })).toEqual(expected)
  })

  it('fetches each dictionary page once for streets apart in one row group', async () => {
    // Two streets of Aldino at the two ends of a row group: two runs of pages.
    const { fetch, file } = await openPoints()
    const aldino = (min: unknown, max: unknown) =>
      (min as string) <= '021001' && '021001' <= (max as string)
    await file.preparePageIndex(file.groupsWhere('codice_istat', aldino))
    const rows = await file.readWhere(streetFilter('021001', 1210589n, 1210652n))
    expect(new Set(rows.map((r) => r.street_id))).toEqual(new Set([1210589n, 1210652n]))
    expect(repeated(fetch)).toEqual([])
  })

  it('fetches the page index of row groups in two requests, once', async () => {
    const { fetch, layout, file } = await openPoints()
    const groups = file.groupsWhere('codice_istat', vacone)
    expect(groups.length).toBeGreaterThan(1)
    const before = fetch.log.length
    await file.preparePageIndex(groups)
    // The column indexes of the groups, then their offset indexes.
    expect(fetch.log.slice(before).map((r) => layout.regionOfRequest(r))).toEqual([
      'page index',
      'page index',
    ])
    await file.preparePageIndex(groups)
    await file.preparePageIndex(groups.slice(1))
    expect(fetch.log.length).toBe(before + 2)
  })

  it('reads only data pages, fewer bytes than whole groups, once the page index is held', async () => {
    const { fetch, layout, file } = await openPoints(ONE_COMUNE_ROOT)
    await file.preparePageIndex(file.groupsWhere('codice_istat', vacone))
    const before = fetch.log.length
    const rows = await file.readWhere(streetFilter(VACONE, SAN_GIOVANNI))
    expect(rows).toHaveLength(53)
    const made = fetch.log.slice(before)
    expect(made.length).toBeGreaterThan(0)
    expect(made.map((r) => layout.regionOfRequest(r))).toEqual(made.map(() => 'pages'))
    const groupBytes = layout.metadata.row_groups.reduce(
      (sum, group) => sum + Number(group.total_compressed_size),
      0,
    )
    expect(made.reduce((sum, r) => sum + r.bytes, 0)).toBeLessThan(groupBytes / 2)
  })

  it('serves the page index to a read while it is still arriving, without fetching it twice', async () => {
    const { fetch, layout, file } = await openPoints()
    fetch.delay = 20
    const holding = file.preparePageIndex(file.groupsWhere('codice_istat', vacone))
    const rows = await file.readWhere(streetFilter(VACONE, SAN_GIOVANNI))
    await holding
    expect(rows).toHaveLength(53)
    const index = fetch.log.filter((r) => layout.regionOfRequest(r) === 'page index')
    expect(index).toHaveLength(2)
    expect(repeated(fetch)).toEqual([])
  })

  it('answers the same filter again from memory, with frozen rows in a fresh array', async () => {
    const { fetch, file } = await openPoints()
    const first = await file.readWhere(streetFilter(VACONE, SAN_GIOVANNI))
    const before = fetch.requests
    const again = await file.readWhere(streetFilter(VACONE, SAN_GIOVANNI))
    expect(fetch.requests).toBe(before)
    expect(again).toEqual(first)
    expect(again).not.toBe(first)
    expect(Object.isFrozen(again[0])).toBe(true)
    again.length = 0
    expect(await file.readWhere(streetFilter(VACONE, SAN_GIOVANNI))).toHaveLength(53)
  })

  it('lets two reads of a street share one read, and rejects only the caller that aborted', async () => {
    const single = await openPoints()
    await single.file.readWhere(streetFilter(VACONE, SAN_GIOVANNI))
    const requests = single.fetch.log.length

    const { fetch, file } = await openPoints()
    fetch.delay = 20
    const settled: string[] = []
    const first = new AbortController()
    const older = file.readWhere(streetFilter(VACONE, SAN_GIOVANNI), { signal: first.signal })
    older.catch(() => settled.push('older'))
    const newer = file.readWhere(streetFilter(VACONE, SAN_GIOVANNI), {
      signal: new AbortController().signal,
    })
    void newer.then(() => settled.push('newer'))
    first.abort()
    await expect(older).rejects.toBe(first.signal.reason)
    expect(await newer).toHaveLength(53)
    // The aborted call rejected at once, before the bytes arrived.
    expect(settled).toEqual(['older', 'newer'])
    expect(fetch.log).toHaveLength(requests)
    expect(fetch.log.some((r) => r.aborted)).toBe(false)
    expect(repeated(fetch)).toEqual([])
  })

  it('aborts the shared page read once every caller has aborted, and caches nothing', async () => {
    const { fetch, file } = await openPoints()
    fetch.delay = 50
    const [a, b] = [new AbortController(), new AbortController()]
    const logged = fetch.log.length
    const one = file.readWhere(streetFilter(VACONE, SAN_GIOVANNI), { signal: a.signal })
    const two = file.readWhere(streetFilter(VACONE, SAN_GIOVANNI), { signal: b.signal })
    await sleep(5)
    const pending = fetch.log.slice(logged)
    expect(pending.length).toBeGreaterThan(0)
    a.abort()
    await expect(one).rejects.toBe(a.signal.reason)
    await sleep(10)
    expect(pending.some((r) => r.signal!.aborted)).toBe(false)
    b.abort()
    await expect(two).rejects.toBe(b.signal.reason)
    await sleep(10)
    expect(pending.every((r) => r.signal!.aborted)).toBe(true)
    fetch.delay = 0
    const before = fetch.requests
    expect(await file.readWhere(streetFilter(VACONE, SAN_GIOVANNI))).toHaveLength(53)
    expect(fetch.requests).toBeGreaterThan(before)
  })

  it('drops the page index it holds with the asset when a file changed', async () => {
    const fetch = fileFetch(ROOT)
    const layout = fileLayout(readFileSync(join(ROOT, CIVICI_PATH)))
    const index = await openIndex(ADDRESSES, fetch)
    const read = (id: bigint) =>
      index.run(async () => {
        const file = await index.open('address-points')
        await file.preparePageIndex(file.groupsWhere('codice_istat', vacone))
        return file.readWhere(streetFilter(VACONE, id))
      })
    const pageIndexReads = () =>
      fetch.log.filter((r) => r.url === CIVICI && layout.regionOfRequest(r) === 'page index')
    await read(SAN_GIOVANNI)
    expect(pageIndexReads()).toHaveLength(2)
    const size = readFileSync(join(ROOT, CIVICI_PATH)).length
    fetch.reportSize(CIVICI_PATH, size + 1, 1)
    // Another street: its first page request finds the file changed.
    expect((await read(468301n)).length).toBeGreaterThan(0)
    expect(requestsTo(fetch, ADDRESSES)).toHaveLength(2)
    // The new asset fetched the page index again, after the reload.
    const reload = fetch.log.lastIndexOf(requestsTo(fetch, ADDRESSES)[1]!)
    expect(pageIndexReads()).toHaveLength(4)
    expect(pageIndexReads().every((r, i) => i < 2 || fetch.log.indexOf(r) > reload)).toBe(true)
  })
})

describe('prefetch', () => {
  it('runs a task that nobody waits for and ignores its failure', async () => {
    const index = await openIndex(ADDRESSES, fileFetch(ROOT))
    let ran: AbortSignal | undefined
    index.prefetch(async (signal) => {
      ran = signal
      throw new Error('ignored')
    })
    await sleep(5)
    expect(ran?.aborted).toBe(false)
  })

  it('aborts the signal of a task under way when the collection is loaded again', async () => {
    const fetch = fileFetch(ROOT)
    const index = await openIndex(ADDRESSES, fetch)
    let signal: AbortSignal | undefined
    index.prefetch(async (s) => {
      signal = s
    })
    fetch.respond(VIE_PATH, 404)
    await expect(
      index.run(async () => {
        await index.open('address-streets')
      }),
    ).rejects.toBeInstanceOf(StaleIndexError)
    expect(signal?.aborted).toBe(true)
    let next: AbortSignal | undefined
    index.prefetch(async (s) => {
      next = s
    })
    expect(next?.aborted).toBe(false)
  })
})

describe('openIndex', () => {
  const streetCount = (index: Awaited<ReturnType<typeof openIndex>>, signal?: AbortSignal) =>
    index.run(
      async () => {
        const file = await index.open('address-streets', { signal })
        const rows = await file.readRows(file.groupsWhere('codice_istat', vacone), { signal })
        return rows.filter((r) => r.codice_istat === VACONE).length
      },
      { signal },
    )

  it('opens each asset once and shares its row-group cache', async () => {
    const fetch = fileFetch(ROOT)
    const index = await openIndex(ADDRESSES, fetch)
    expect(index.collection.assets('address-points')[0]!.url).toBe(CIVICI)
    expect(await index.open('address-streets')).toBe(await index.open('address-streets'))
    const count = await streetCount(index)
    const before = fetch.requests
    expect(await streetCount(index)).toBe(count)
    expect(fetch.requests).toBe(before)
  })

  it('rejects an open aborted after the footer arrived, and keeps the footer', async () => {
    const { files, fetch, controller, arm } = abortOnFirstResponse()
    const index = await openIndex(ADDRESSES, fetch)
    arm()
    const opening = index.open('address-streets', { signal: controller.signal })
    await expect(opening).rejects.toMatchObject({ name: 'AbortError' })
    const before = files.requests
    await index.open('address-streets')
    expect(files.requests).toBe(before)
  })

  it('opens an asset chosen by a predicate, and rejects a role the collection lacks', async () => {
    const index = await openIndex(ADDRESSES, fileFetch(ROOT))
    const file = await index.open((asset) => asset.key === 'access-points')
    expect(file.asset.url).toBe(CIVICI)
    await expect(index.open('gazetteer-index')).rejects.toThrow(/gazetteer-index/)
  })

  it('reloads the collection once when a file changed, then succeeds', async () => {
    const fetch = fileFetch(ROOT)
    const index = await openIndex(ADDRESSES, fetch)
    const expected = await streetCount(await openIndex(ADDRESSES, fileFetch(ROOT)))
    fetch.reportSize(VIE_PATH, streetsStac['file:size'] + 1, 1)
    expect(await streetCount(index)).toBe(expected)
    // The second load asks the browser to revalidate its cached copy.
    expect(requestsTo(fetch, ADDRESSES).map((r) => r.cache)).toEqual([undefined, 'no-cache'])
  })

  it('drops the cached row groups when a file changed after they were read', async () => {
    const fetch = fileFetch(ROOT)
    const index = await openIndex(ADDRESSES, fetch)
    const count = await streetCount(index)
    const before = await index.open('address-streets')
    fetch.reportSize(VIE_PATH, streetsStac['file:size'] + 1, 1)
    // The cached groups answer without a request, so the change shows on a new group.
    await index.run(async () => {
      const file = await index.open('address-streets')
      return file.readRows(file.groupsWhere('codice_istat', (min) => min === '001255'))
    })
    expect(await index.open('address-streets')).not.toBe(before)
    expect(await streetCount(index)).toBe(count)
  })

  it('fails with StaleIndexError on a second mismatch, after one reload', async () => {
    const fetch = fileFetch(ROOT)
    const index = await openIndex(ADDRESSES, fetch)
    fetch.reportSize(VIE_PATH, streetsStac['file:size'] + 1)
    await expect(streetCount(index)).rejects.toBeInstanceOf(StaleIndexError)
    expect(requestsTo(fetch, ADDRESSES)).toHaveLength(2)
  })

  it('reloads the collection when a later release removed the old files', async () => {
    const root = await copyOfFixtures()
    try {
      const fetch = fileFetch(root)
      const index = await openIndex(ADDRESSES, fetch)
      const expected = await streetCount(await openIndex(ADDRESSES, fileFetch(ROOT)))
      await publishRelease(root, '2026-11-02', '2026-11-09')
      expect(await streetCount(index)).toBe(expected)
      expect(requestsTo(fetch, VIE).map((r) => r.status)).toEqual([404])
      expect(requestsTo(fetch, ADDRESSES)).toHaveLength(2)
      expect((await index.open('address-streets')).asset.url).toBe(
        `${ORIGIN}indirizzi-index/2026-11-09/vie.parquet`,
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('fails with StaleIndexError after one reload when a file stays gone', async () => {
    const fetch = fileFetch(ROOT)
    const index = await openIndex(ADDRESSES, fetch)
    fetch.respond(VIE_PATH, 404)
    const counting = streetCount(index)
    await expect(counting).rejects.toBeInstanceOf(StaleIndexError)
    await expect(counting).rejects.toMatchObject({ url: VIE, status: 404 })
    expect(requestsTo(fetch, ADDRESSES)).toHaveLength(2)
  })

  it('does not reload for other errors', async () => {
    const fetch = fileFetch(ROOT)
    const index = await openIndex(ADDRESSES, fetch)
    const failure = new Error('boom')
    await expect(
      index.run(async () => {
        throw failure
      }),
    ).rejects.toBe(failure)
    expect(requestsTo(fetch, ADDRESSES)).toHaveLength(1)
  })

  it('rejects an aborted run with the AbortError and does not reload', async () => {
    const fetch = fileFetch(ROOT)
    const index = await openIndex(ADDRESSES, fetch)
    const controller = new AbortController()
    const counting = streetCount(index, controller.signal)
    controller.abort()
    await expect(counting).rejects.toBe(controller.signal.reason)
    expect(requestsTo(fetch, ADDRESSES)).toHaveLength(1)
  })
})

describe('codecs', () => {
  it('decodes zstd itself and leaves snappy and uncompressed pages to hyparquet', () => {
    expect(Object.keys(compressors)).toEqual(['ZSTD'])
  })

  it('depends on hyparquet and fzstd only', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    expect(Object.keys(pkg.dependencies).sort()).toEqual(['fzstd', 'hyparquet'])
  })
})
