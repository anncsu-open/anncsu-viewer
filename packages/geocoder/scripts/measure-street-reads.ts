// Measures how long a browser waits for the access points of a chosen street,
// on the link model of the civici spike: each request waits 100 ms for its
// first byte, then the transfers in flight share 4 Mbit/s equally. Two
// models of the connection are run for every street. "Multiplexed" is one
// HTTP/2 or HTTP/3 connection: every request goes out at once. "6 connections"
// is HTTP/1.1, which is what the default data host (the r2.dev URL in
// src/config.ts) negotiates: at most six requests in flight per origin, the
// others queue until a slot frees and then wait 100 ms for their first byte.
// The six connections are taken as already open, so no TLS setup is counted.
// Time is virtual and moves only while the JavaScript side waits, so decoding
// is not counted. The reads are the package's own, served by the test helper
// fileFetch from the published index in data/ at the repository root.
//
// Run from the repository root, after building the index into data/:
//
//   npx jiti packages/geocoder/scripts/measure-street-reads.ts
//
// For each street it prints three rows: the background prefetch of the
// comune (the access points' footer and the page index of the comune's row
// groups), the street read after that prefetch, and the street read with
// nothing of the access points in memory (footer, page index, then pages).

import { open } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { parquetMetadata } from 'hyparquet'
import { openAddresses } from '../src/addresses'
import { openIndex, type ParquetAsset } from '../src/parquet'
import { loadCollection } from '../src/stac'
import { fileFetch, type FileFetch } from '../test/helpers/fileFetch'

const ROOT = fileURLToPath(new URL('../../../data/', import.meta.url))
const ORIGIN = 'http://data.test/'
const COLLECTION = `${ORIGIN}indirizzi-index/collection.json`
const LATENCY_MS = 100
const MBIT = 4
/** A browser opens at most six HTTP/1.1 connections to one origin. */
const HTTP1_CONNECTIONS = 6

interface Street {
  label: string
  code: string
  id: number
  /** Typed to load the comune's streets, as a user would. */
  text: string
}

const STREETS: Street[] = [
  { label: 'Roma, VIA APPIA NUOVA', code: '058091', id: 907386, text: 'via appia nuova' },
  { label: 'Roma, VIA CASILINA', code: '058091', id: 909003, text: 'via casilina' },
  { label: 'Roma, VIA DEL CORSO', code: '058091', id: 910862, text: 'via del corso' },
  // Straddles one of Rome's internal row-group boundaries.
  { label: 'Roma, VIA ANTONIO BERTOLONI', code: '058091', id: 907201, text: 'via antonio bertoloni' },
  { label: 'Vacone, VIA SAN GIOVANNI', code: '057072', id: 468312, text: 'via san giovanni' },
  // Retorbido is the median comune by access points and VIA FONTI its
  // longest street, as the spike found them.
  { label: 'Retorbido, VIA FONTI', code: '018121', id: 729628, text: 'via fonti' },
]

interface Transfer {
  bytes: number
  issued: number
  done?: number
  round?: number
  resolve: () => void
}

/** The simulated link: latency per request, then bandwidth shared by the transfers in flight. */
class Link {
  /** Off while a measurement is set up: requests then go straight to the files. */
  on = false
  now = 0
  log: Transfer[] = []
  /** File reads under way: the clock waits for them, since they stand for no network time. */
  reading = 0
  private waiting: { at: number; transfer: Transfer }[] = []
  /** Requests that wait for a free connection (HTTP/1.1 model only). */
  private queued: Transfer[] = []
  private active: { remaining: number; transfer: Transfer }[] = []
  private readonly bytesPerMs = (MBIT * 1e6) / 8 / 1000

  /** @param connections requests allowed in flight at once; Infinity for a multiplexed connection. */
  constructor(private readonly connections = Infinity) {}

  request(bytes: number): Promise<void> {
    return new Promise((resolve) => {
      const transfer: Transfer = { bytes, issued: this.now, resolve }
      this.log.push(transfer)
      this.queued.push(transfer)
      this.dispatch()
    })
  }

  /** Sends queued requests while a connection is free. */
  private dispatch() {
    while (this.queued.length && this.waiting.length + this.active.length < this.connections) {
      this.waiting.push({ at: this.now + LATENCY_MS, transfer: this.queued.shift()! })
    }
  }

  /** Moves the clock to the next first byte or last byte. False when nothing is in flight. */
  step(): boolean {
    const nextStart = Math.min(Infinity, ...this.waiting.map((w) => w.at))
    const share = this.active.length ? this.bytesPerMs / this.active.length : 0
    const nextDone = share
      ? this.now + Math.min(...this.active.map((a) => a.remaining)) / share
      : Infinity
    const at = Math.min(nextStart, nextDone)
    if (!Number.isFinite(at)) return false
    for (const a of this.active) a.remaining -= (at - this.now) * share
    this.now = at
    const done = this.active.filter((a) => a.remaining <= 1e-6)
    this.active = this.active.filter((a) => a.remaining > 1e-6)
    for (const a of done) this.finish(a.transfer)
    const starting = this.waiting.filter((w) => w.at <= this.now + 1e-9)
    this.waiting = this.waiting.filter((w) => w.at > this.now + 1e-9)
    for (const w of starting) {
      if (w.transfer.bytes === 0) this.finish(w.transfer)
      else this.active.push({ remaining: w.transfer.bytes, transfer: w.transfer })
    }
    this.dispatch()
    return true
  }

  private finish(transfer: Transfer) {
    transfer.done = this.now
    transfer.resolve()
  }

  /** Runs `task` to the end on the virtual clock. */
  async run<T>(task: () => Promise<T>): Promise<T> {
    let settled = false
    const result = task().finally(() => (settled = true))
    result.catch(() => {})
    const idle = () => new Promise((resolve) => setImmediate(resolve))
    for (;;) {
      do {
        await idle()
        await idle()
      } while (this.reading > 0)
      if (settled) break
      if (!this.step()) throw new Error('nothing in flight and the task has not ended')
    }
    return result
  }

  /** Requests, bytes, sequential round trips and the wait. */
  summary() {
    for (const t of this.log) {
      const before = this.log.filter((q) => q !== t && q.done !== undefined && q.done <= t.issued)
      t.round = 1 + Math.max(0, ...before.map((q) => q.round ?? 0))
    }
    return {
      requests: this.log.length,
      bytes: this.log.reduce((sum, t) => sum + t.bytes, 0),
      rounds: Math.max(0, ...this.log.map((t) => t.round!)),
      waitMs: this.now,
    }
  }
}

/** A fetch through the link while `link.on`, straight to the files otherwise. */
function linkedFetch(files: FileFetch, link: Link) {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (!link.on) return files(input, init)
    link.reading++
    let body: ArrayBuffer
    let response: Response
    try {
      response = await files(input, init)
      body = await response.arrayBuffer()
    } finally {
      link.reading--
    }
    await link.request(body.byteLength)
    const delivered = new Response(body, { status: response.status, headers: response.headers })
    // Answered at once, so that the clock does not move between the last byte and the reader.
    Object.defineProperty(delivered, 'arrayBuffer', { value: async () => body })
    return delivered
  }
}

/** Where a range falls in the access points file: footer, page index or pages. */
async function civiciRegions(path: string) {
  const file = await open(path, 'r')
  try {
    const { size } = await file.stat()
    const tail = Buffer.alloc(8)
    await file.read(tail, 0, 8, size - 8)
    const footerLength = tail.readUInt32LE(0)
    const footer = Buffer.alloc(footerLength + 8)
    await file.read(footer, 0, footerLength + 8, size - footerLength - 8)
    const metadata = parquetMetadata(
      footer.buffer.slice(footer.byteOffset, footer.byteOffset + footer.byteLength),
    )
    let indexStart = Infinity
    for (const group of metadata.row_groups) {
      for (const chunk of group.columns) {
        if (chunk.column_index_offset !== undefined) {
          indexStart = Math.min(indexStart, Number(chunk.column_index_offset))
        }
      }
    }
    const footerStart = size - footerLength - 8
    return (range: string | null) => {
      const start = Number(/^bytes=(\d+)-/.exec(range ?? '')?.[1] ?? size)
      return start >= footerStart ? 'footer' : start >= indexStart ? 'page index' : 'pages'
    }
  } finally {
    await file.close()
  }
}

const comuneGroups = (file: ParquetAsset, code: string) =>
  file.groupsWhere('codice_istat', (min, max) => String(min) <= code && code <= String(max))

/** The street's access point ids from whole row groups, as the package read them before. */
async function truth(files: FileFetch, street: Street): Promise<number[]> {
  const index = await openIndex(COLLECTION, files)
  const file = await index.open('address-points')
  const inComune = new Set(comuneGroups(file, street.code))
  const wanted = BigInt(street.id)
  const groups = file
    .groupsWhere(
      'street_id',
      (min, max) => BigInt(min as bigint) <= wanted && wanted <= BigInt(max as bigint),
    )
    .filter((g) => inComune.has(g))
  const rows = await file.readRows(groups, { columns: ['codice_istat', 'street_id', 'id'] })
  return rows
    .filter((r) => r.codice_istat === street.code && r.street_id === wanted)
    .map((r) => Number(r.id))
}

const waitUntil = async (done: () => boolean) => {
  while (!done()) await new Promise((resolve) => setTimeout(resolve, 5))
}

interface Row {
  street: string
  step: string
  kb: number
  requests: number
  rounds: number
  waitS: number
  wait6S?: number
  note: string
}

async function measure(
  street: Street,
  regionOf: (range: string | null) => string,
  connections: number,
): Promise<Row[]> {
  const rows: Row[] = []
  const add = (step: string, link: Link, note = '') => {
    const s = link.summary()
    rows.push({
      street: street.label,
      step,
      kb: s.bytes / 1000,
      requests: s.requests,
      rounds: s.rounds,
      waitS: s.waitMs / 1000,
      note,
    })
  }
  const expected = await truth(fileFetch(ROOT), street)

  // The background prefetch, on its own: footer, then the comune's page index.
  {
    const files = fileFetch(ROOT)
    const link = new Link(connections)
    const index = await openIndex(COLLECTION, linkedFetch(files, link))
    link.on = true
    await link.run(async () => {
      const file = await index.open('address-points')
      await file.preparePageIndex(comuneGroups(file, street.code))
    })
    add('prefetch (footer + page index of the comune)', link)
  }

  // The street after the prefetch: the comune's streets are in, and so are
  // the footer and page index of its access points.
  {
    const files = fileFetch(ROOT)
    const link = new Link(connections)
    const addresses = await openAddresses({ url: COLLECTION, fetch: linkedFetch(files, link) })
    const [found] = await addresses.streets(street.code, street.text)
    if (found?.streetId !== street.id) throw new Error(`${street.text} did not find ${street.id}`)
    await waitUntil(() =>
      files.log.some((r) => r.url.endsWith('civici.parquet') && regionOf(r.range) === 'page index'),
    )
    await waitUntil(() => files.log.every((r) => r.status !== 0))
    await new Promise((resolve) => setTimeout(resolve, 50))
    const before = files.log.length
    link.on = true
    const points = await link.run(() =>
      addresses.lookup({ codiceIstat: street.code, streetId: street.id }),
    )
    const regions = new Set(files.log.slice(before).map((r) => regionOf(r.range)))
    const exact = JSON.stringify(points.map((p) => p.id)) === JSON.stringify(expected)
    add(
      'street after the prefetch',
      link,
      `${points.length} points, ${exact ? 'same as whole groups' : 'DIFFERS from whole groups'}, requests for ${[...regions].join(', ')}`,
    )
  }

  // The street with nothing of the access points in memory, as streetPoints
  // reads it when the prefetch has not started.
  {
    const files = fileFetch(ROOT)
    const link = new Link(connections)
    const index = await openIndex(COLLECTION, linkedFetch(files, link))
    link.on = true
    const points = await link.run(async () => {
      const file = await index.open('address-points')
      await file.preparePageIndex(comuneGroups(file, street.code))
      return file.readWhere({
        codice_istat: { $eq: street.code },
        street_id: { $in: [BigInt(street.id)] },
      })
    })
    const exact = JSON.stringify(points.map((p) => Number(p.id))) === JSON.stringify(expected)
    add(
      'street, no prefetch (footer, page index, pages)',
      link,
      `${points.length} points, ${exact ? 'same as whole groups' : 'DIFFERS from whole groups'}`,
    )
  }
  return rows
}

async function main() {
  const collection = await loadCollection(COLLECTION, fileFetch(ROOT))
  const civici = new URL(collection.assets('address-points')[0]!.url).pathname.slice(1)
  const regionOf = await civiciRegions(`${ROOT}${civici}`)
  const results: Row[] = []
  for (const street of STREETS) {
    const multiplexed = await measure(street, regionOf, Infinity)
    const capped = await measure(street, regionOf, HTTP1_CONNECTIONS)
    multiplexed.forEach((row, i) => {
      // Same reads in both runs; only the time differs.
      if (capped[i]!.requests !== row.requests) throw new Error(`${row.street}: request counts differ`)
      results.push({ ...row, wait6S: capped[i]!.waitS })
    })
    process.stderr.write(`${street.label} done\n`)
  }
  console.log(`Link: ${LATENCY_MS} ms to the first byte of each request, ${MBIT} Mbit/s shared. Wait (s) is multiplexed (HTTP/2 or HTTP/3); wait over ${HTTP1_CONNECTIONS} connections is HTTP/1.1 with at most ${HTTP1_CONNECTIONS} requests in flight, connections already open.\n`)
  console.log('| Street | Step | KB | Requests | Round trips | Wait (s) | Wait, 6 connections (s) | Notes |')
  console.log('|---|---|--:|--:|--:|--:|--:|---|')
  for (const r of results) {
    const cells = [
      r.street,
      r.step,
      r.kb.toFixed(1),
      r.requests,
      r.rounds,
      r.waitS.toFixed(2),
      r.wait6S!.toFixed(2),
      r.note,
    ]
    console.log(`| ${cells.join(' | ')} |`)
  }
}

await main()
