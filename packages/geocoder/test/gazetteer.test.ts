import { readFileSync } from 'node:fs'
import { copyFile, cp, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parquetMetadata } from 'hyparquet'
import { describe, expect, it } from 'vitest'
import { openGazetteer, type Place } from '../src/gazetteer-entry'
import { compareRank, matchClass, scoreOf, type Rank } from '../src/rank'
import { fileFetch, type FileFetch } from './helpers/fileFetch'

const ROOT = fileURLToPath(new URL('./fixtures/data/', import.meta.url))
const ORIGIN = 'http://fixtures.test/'
const URL_ = `${ORIGIN}gazetteer/collection.json`
const COMUNI_PATH = 'gazetteer/2026-11-02/comuni.parquet'
const COMUNI = `${ORIGIN}${COMUNI_PATH}`
const VACONE = '057072'

const comuniBytes = readFileSync(join(ROOT, COMUNI_PATH))
const comuniMetadata = parquetMetadata(
  comuniBytes.buffer.slice(comuniBytes.byteOffset, comuniBytes.byteOffset + comuniBytes.length),
)

/** The byte span of each row group of the fixture gazetteer, from its column chunks. */
const groupSpans = comuniMetadata.row_groups.map((group) => {
  let start = Infinity
  let end = 0
  for (const chunk of group.columns) {
    const meta = chunk.meta_data!
    const first = Number(meta.dictionary_page_offset ?? meta.data_page_offset)
    start = Math.min(start, first)
    end = Math.max(end, first + Number(meta.total_compressed_size))
  }
  return { start, end }
})

/** The row groups whose bytes the requests to the gazetteer file touched, footer read left out. */
function groupsRead(fetch: FileFetch, url = COMUNI): number[] {
  const touched = new Set<number>()
  for (const record of fetch.log) {
    const m = /^bytes=(\d+)-(\d+)$/.exec(record.range ?? '')
    if (record.url !== url || !m) continue
    const start = Number(m[1])
    const end = Number(m[2]) + 1
    groupSpans.forEach((span, g) => {
      if (start < span.end && span.start < end) touched.add(g)
    })
  }
  return [...touched].sort((a, b) => a - b)
}

const ids = (places: Place[]) => places.map((p) => p.featureId)

async function open(options: { fullLoadBytes?: number; fetch?: FileFetch; url?: string } = {}) {
  const fetch = options.fetch ?? fileFetch(ROOT)
  const gazetteer = await openGazetteer({
    url: options.url ?? URL_,
    fetch,
    fullLoadBytes: options.fullLoadBytes,
  })
  return { fetch, gazetteer }
}

/**
 * A copy of the fixture tree whose gazetteer collection also has a prominent
 * asset: the same rows in a file of its own, so its requests can be told apart.
 */
async function withProminentAsset() {
  const root = await mkdtemp(join(tmpdir(), 'geocoder-gazetteer-'))
  await cp(ROOT, root, { recursive: true })
  const release = join(root, dirname(COMUNI_PATH))
  await copyFile(join(release, 'comuni.parquet'), join(release, 'prominent.parquet'))
  const path = join(root, 'gazetteer', 'collection.json')
  const collection = JSON.parse(await readFile(path, 'utf8'))
  collection.assets.prominent = {
    ...collection.assets.index,
    href: './2026-11-02/prominent.parquet',
    roles: ['data', 'gazetteer-index', 'prominent'],
  }
  await writeFile(path, JSON.stringify(collection))
  return resolve(root)
}

describe('matchClass', () => {
  it.each([
    ['vacone', 'vacone', 'exact'],
    ['vacone', 'vac', 'prefix'],
    ['sant ambrogio di torino', 'ambr', 'wordPrefix'],
    ['pre-saint-didier', 'saint', 'wordPrefix'],
    ["sant'ambrogio di torino", 'ambrogio', 'wordPrefix'],
    ['xab ab', 'ab', 'wordPrefix'], // the second occurrence starts a word
    ['roccabianca', 'bianca', 'substring'],
    ['vacone', 'roma', undefined],
    ['vacone', '', undefined],
  ])('classes "%s" against "%s" as %s', (name, query, expected) => {
    expect(matchClass(name, query)).toBe(expected)
  })
})

describe('compareRank', () => {
  const key = (rank: Rank, name: string, id: string | number | bigint, count?: number) => ({
    rank,
    name,
    id,
    count,
  })

  it('orders by match class first', () => {
    const order = ['exact', 'prefix', 'wordPrefix', 'substring', 'fuzzy'] as const
    const keys = order.map((matchClass) => key({ matchClass, similarity: 1 }, 'x', 1))
    expect([...keys].reverse().sort(compareRank)).toEqual(keys)
  })

  it('puts the more similar fuzzy match first, then the shorter name, then the id', () => {
    const close = key({ matchClass: 'fuzzy', similarity: 0.97 }, 'vacone', '2')
    const far = key({ matchClass: 'fuzzy', similarity: 0.91 }, 'roma', '1')
    expect(compareRank(close, far)).toBeLessThan(0)
    const short = key({ matchClass: 'prefix' }, 'roma', '9')
    const long = key({ matchClass: 'prefix' }, 'roccabianca', '1')
    expect(compareRank(short, long)).toBeLessThan(0)
    expect(
      compareRank(
        key({ matchClass: 'exact' }, 'castro', '016065'),
        key({ matchClass: 'exact' }, 'castro', '075096'),
      ),
    ).toBeLessThan(0)
    expect(
      compareRank(key({ matchClass: 'exact' }, 'a', 9n), key({ matchClass: 'exact' }, 'a', 10n)),
    ).toBeLessThan(0)
  })

  it('puts the larger comune or street first after the class, before the shorter name', () => {
    // Address counts of the 2026-11-02 gazetteer; "gen" and "mil" find all four by prefix.
    const prefix: Rank = { matchClass: 'prefix' }
    const genga = key(prefix, 'Genga', '042020', 1698)
    const genova = key(prefix, 'Genova', '010025', 133247)
    expect([genga, genova].sort(compareRank)).toEqual([genova, genga])
    const milo = key(prefix, 'Milo', '087026', 1932)
    const milano = key(prefix, 'Milano', '015146', 66410)
    expect([milo, milano].sort(compareRank)).toEqual([milano, milo])
    // The class, and the similarity of a typo, still come first.
    expect(compareRank(key({ matchClass: 'exact' }, 'Milo', '087026', 1932), milano)).toBeLessThan(
      0,
    )
    const close = key({ matchClass: 'fuzzy', similarity: 0.97 }, 'Milo', '087026', 1932)
    const far = key({ matchClass: 'fuzzy', similarity: 0.91 }, 'Milano', '015146', 66410)
    expect(compareRank(close, far)).toBeLessThan(0)
    // Without a count on both sides, the shorter name.
    expect(compareRank(key(prefix, 'Genga', '042020'), genova)).toBeLessThan(0)
  })

  it('gives a higher score to a better rank', () => {
    const ranks: Rank[] = [
      { matchClass: 'exact' },
      { matchClass: 'prefix' },
      { matchClass: 'wordPrefix' },
      { matchClass: 'substring' },
      { matchClass: 'fuzzy', similarity: 0.99 },
      { matchClass: 'fuzzy', similarity: 0.9 },
    ]
    const scores = ranks.map(scoreOf)
    expect([...scores].sort((a, b) => b - a)).toEqual(scores)
    expect(new Set(scores).size).toBe(scores.length)
  })
})

describe('openGazetteer, whole file', () => {
  it('finds Vacone by its exact name, with its province and bbox', async () => {
    const { gazetteer } = await open()
    const [first] = await gazetteer.search('vacone')
    expect(first).toMatchObject({
      type: 'place',
      featureId: VACONE,
      name: 'Vacone',
      label: 'Vacone',
      parentName: 'Rieti',
      rank: { matchClass: 'exact' },
    })
    expect(first!.bbox).toHaveLength(4)
    for (const n of first!.bbox) expect(Number.isFinite(n)).toBe(true)
    const [xmin, ymin, xmax, ymax] = first!.bbox
    expect(xmin).toBeLessThan(xmax)
    expect(ymin).toBeLessThan(ymax)
    expect(first!.score).toBe(scoreOf({ matchClass: 'exact' }))
  })

  it('tells the two Castro apart by their province, the one with more addresses first', async () => {
    const { gazetteer } = await open()
    const places = await gazetteer.search('castro')
    // Castro (Lecce) has 2,390 addresses, Castro (Bergamo) 337.
    expect(ids(places)).toEqual(['075096', '016065'])
    expect(places.map((p) => p.label)).toEqual(['Castro (Lecce)', 'Castro (Bergamo)'])
    expect(places.map((p) => p.name)).toEqual(['Castro', 'Castro'])
  })

  it('puts the comune with more addresses before a shorter name that matched as well', async () => {
    const { gazetteer } = await open()
    // Sant'Ambrogio di Torino has 2,209 addresses, Savona 628 in the fixture.
    const places = await gazetteer.search('sa')
    expect(places.map((p) => [p.featureId, p.rank.matchClass])).toEqual([
      ['001255', 'prefix'],
      ['009056', 'prefix'],
    ])
  })

  it('shows a German name first, with the Italian one after it', async () => {
    const { gazetteer } = await open()
    const places = await gazetteer.search('aldein')
    expect(ids(places)).toEqual(['021001'])
    expect(places[0]).toMatchObject({ name: 'Aldino', label: 'Aldein (Aldino)' })
    expect(places[0]!.rank.matchClass).toBe('exact')
  })

  it('labels a match on the Italian name with that name alone', async () => {
    const { gazetteer } = await open()
    const places = await gazetteer.search('ald')
    expect(ids(places)).toEqual(['021001'])
    expect(places[0]).toMatchObject({ name: 'Aldino', label: 'Aldino' })
  })

  it.each(['sant ambrogio', 'sant’ambrogio', "Sant'Ambrogio"])(
    'finds Sant’Ambrogio di Torino from "%s"',
    async (text) => {
      const { gazetteer } = await open()
      const places = await gazetteer.search(text)
      expect(ids(places)).toEqual(['001255'])
      expect(places[0]).toMatchObject({
        name: "Sant'Ambrogio di Torino",
        label: "Sant'Ambrogio di Torino",
        rank: { matchClass: 'prefix' },
      })
    },
  )

  it.each(['vacnoe', 'vcaone', 'avcone'])('finds Vacone from the typo "%s"', async (text) => {
    const { gazetteer } = await open()
    const places = await gazetteer.search(text)
    expect(places[0]).toMatchObject({ featureId: VACONE, label: 'Vacone' })
    expect(places[0]!.rank.matchClass).toBe('fuzzy')
    expect(places[0]!.rank.similarity).toBeGreaterThanOrEqual(0.9)
    expect(places[0]!.score).toBeLessThan(scoreOf({ matchClass: 'substring' }))
  })

  it('takes a typo only from a similarity of 0.90', async () => {
    const { gazetteer } = await open()
    expect(await gazetteer.search('bacone')).toEqual([]) // 0.889 to vacone
    const places = await gazetteer.search('vacona') // 0.933 to vacone, 0.822 to savona
    expect(ids(places)).toEqual([VACONE])
  })

  it('finds Vacone by prefix and tries no typo when a name matched', async () => {
    const { gazetteer } = await open()
    const places = await gazetteer.search('vac')
    expect(places[0]).toMatchObject({ featureId: VACONE, rank: { matchClass: 'prefix' } })
    expect(places.filter((p) => p.rank.matchClass === 'fuzzy')).toEqual([])
  })

  it('matches the start of a later word, then any part of a name', async () => {
    const { gazetteer } = await open()
    const [ambrogio] = await gazetteer.search('ambrogio')
    expect(ambrogio).toMatchObject({ featureId: '001255', rank: { matchClass: 'wordPrefix' } })
    expect(ambrogio!.label).toBe("Sant'Ambrogio di Torino")
    const [bianca] = await gazetteer.search('bianca')
    expect(bianca).toMatchObject({ featureId: '034030', rank: { matchClass: 'substring' } })
  })

  it('ranks by class, then addresses, with one place per comune', async () => {
    const { gazetteer } = await open()
    const places = await gazetteer.search('a')
    expect(places.map((p) => [p.featureId, p.rank.matchClass])).toEqual([
      ['021001', 'prefix'], // Aldino and Aldein
      ['001255', 'wordPrefix'], // "sant ambrogio" and "sant'ambrogio"
      ['075096', 'substring'], // Castro (Lecce), 2,390 addresses
      ['058091', 'substring'], // Roma, 2,273
      ['034030', 'substring'], // Roccabianca, 1,632
      ['009056', 'substring'], // Savona, 628
      ['057072', 'substring'], // Vacone, 382
      ['016065', 'substring'], // Castro (Bergamo), 337
      ['086009', 'substring'], // Enna, 11
    ])
    expect(places[0]!.label).toBe('Aldino')
    const scores = places.map((p) => p.score)
    expect([...scores].sort((a, b) => b - a)).toEqual(scores)
  })

  it.each(['a', 'sant', 'ald', 'castro', 'o', 'vacnoe'])(
    'gives one result per comune for "%s"',
    async (text) => {
      const { gazetteer } = await open()
      const places = await gazetteer.search(text)
      expect(places.length).toBeGreaterThan(0)
      expect(new Set(ids(places)).size).toBe(places.length)
    },
  )

  it('honours the limit after merging the rows of a comune', async () => {
    const { gazetteer } = await open()
    expect(ids(await gazetteer.search('a', { limit: 2 }))).toEqual(['021001', '001255'])
    expect(await gazetteer.search('a', { limit: 0 })).toEqual([])
  })

  it('keeps the province in a label when the limit leaves out the other Castro', async () => {
    const { gazetteer } = await open()
    const places = await gazetteer.search('castro', { limit: 1 })
    expect(places.map((p) => p.label)).toEqual(['Castro (Lecce)'])
  })

  it('returns nothing for text with nothing to search', async () => {
    const { gazetteer } = await open()
    expect(await gazetteer.search('')).toEqual([])
    expect(await gazetteer.search('  !! ')).toEqual([])
    expect(await gazetteer.search('zzzzzz')).toEqual([])
  })

  it('loads the file once: a later search makes no request', async () => {
    const { fetch, gazetteer } = await open()
    await gazetteer.search('vac')
    const after = fetch.requests
    await gazetteer.search('castro')
    await gazetteer.search('vacnoe')
    await gazetteer.get(VACONE)
    expect(fetch.requests).toBe(after)
  })

  it('returns places a caller can change without changing later results', async () => {
    const { gazetteer } = await open()
    const [first] = await gazetteer.search('vacone')
    first!.bbox[0] = 0
    first!.rank.matchClass = 'fuzzy'
    const [again] = await gazetteer.search('vacone')
    expect(again!.bbox[0]).not.toBe(0)
    expect(again!.rank.matchClass).toBe('exact')
  })

  it('gets a comune by code, under its Italian name', async () => {
    const { gazetteer } = await open()
    expect(await gazetteer.get(VACONE)).toMatchObject({
      type: 'place',
      featureId: VACONE,
      name: 'Vacone',
      label: 'Vacone',
      parentName: 'Rieti',
      rank: { matchClass: 'exact' },
    })
    expect(await gazetteer.get('021001')).toMatchObject({ name: 'Aldino', label: 'Aldino' })
    expect(await gazetteer.get('001255')).toMatchObject({ name: "Sant'Ambrogio di Torino" })
    expect(await gazetteer.get('999999')).toBeUndefined()
  })

  it('rejects with the AbortError, and stops loading the file when its only caller aborts', async () => {
    const { fetch, gazetteer } = await open()
    fetch.delay = 20
    const controller = new AbortController()
    const search = gazetteer.search('vac', { signal: controller.signal })
    controller.abort()
    await expect(search).rejects.toBe(controller.signal.reason)
    await new Promise((resolve) => setTimeout(resolve, 30))
    const gazetteerRequests = fetch.log.filter((r) => r.url === COMUNI)
    expect(gazetteerRequests.length).toBeGreaterThan(0)
    for (const record of gazetteerRequests) expect(record.signal?.aborted).toBe(true)

    await expect(gazetteer.search('vac', { signal: controller.signal })).rejects.toBe(
      controller.signal.reason,
    )
    await expect(gazetteer.get(VACONE, { signal: controller.signal })).rejects.toBe(
      controller.signal.reason,
    )
  })

  it('lets a search join the file load of an aborted one, so each part is read once', async () => {
    const { fetch, gazetteer } = await open()
    fetch.delay = 10
    const first = new AbortController()
    const older = gazetteer.search('v', { signal: first.signal })
    first.abort()
    const newer = gazetteer.search('va', { signal: new AbortController().signal })
    await expect(older).rejects.toBe(first.signal.reason)
    expect((await newer)[0]!.featureId).toBe(VACONE)
    const ranges = fetch.log.filter((r) => r.url === COMUNI).map((r) => r.range)
    expect(ranges.length).toBeGreaterThan(1)
    expect(new Set(ranges).size).toBe(ranges.length)
    expect(groupsRead(fetch)).toEqual([0, 1, 2])
  })

  it('rejects a search aborted after it started, even when it needs no request', async () => {
    const { fetch, gazetteer } = await open()
    await gazetteer.search('vac')
    const after = fetch.requests
    const controller = new AbortController()
    const search = gazetteer.search('vacone', { signal: controller.signal })
    const get = gazetteer.get(VACONE, { signal: controller.signal })
    controller.abort()
    await expect(search).rejects.toBe(controller.signal.reason)
    await expect(get).rejects.toBe(controller.signal.reason)
    expect(fetch.requests).toBe(after)
  })

  it('rejects a search aborted while the file loads, and keeps what arrived', async () => {
    const files = fileFetch(ROOT)
    const controller = new AbortController()
    let gazetteerRequests = 0
    // The first request to the file reads the footer; the abort lands after a row group arrived.
    const fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await files(input, init)
      if (String(input) === COMUNI && ++gazetteerRequests === 2) controller.abort()
      return response
    }, files) as FileFetch
    const gazetteer = await openGazetteer({ url: URL_, fetch })
    const error = await gazetteer.search('vac', { signal: controller.signal }).catch((e) => e)
    expect(error).toBe(controller.signal.reason)
    expect(error.name).toBe('AbortError')

    // The footer and the group that arrived are not read again.
    const before = files.log.length
    const [first] = await gazetteer.search('vac')
    expect(first!.featureId).toBe(VACONE)
    const again = files.log.slice(before).filter((r) => r.url === COMUNI)
    expect(again.length).toBeLessThanOrEqual(2)
  })

  it('reloads the collection once when the file changed on the server', async () => {
    const fetch = fileFetch(ROOT)
    fetch.reportSize(COMUNI_PATH, 99, 1)
    const { gazetteer } = await open({ fetch })
    const [first] = await gazetteer.search('vacone')
    expect(first!.featureId).toBe(VACONE)
    expect(fetch.log.filter((r) => r.url === URL_)).toHaveLength(2)
  })

  it('fails to open a collection without a gazetteer index', async () => {
    await expect(
      openGazetteer({ url: `${ORIGIN}indirizzi-index/collection.json`, fetch: fileFetch(ROOT) }),
    ).rejects.toThrow(/gazetteer-index/)
  })
})

describe('openGazetteer, by range (file larger than fullLoadBytes)', () => {
  it('finds names by prefix, reading only the row groups that can hold them', async () => {
    const cases: [string, string[], number[]][] = [
      ['vac', [VACONE], [2]],
      ['vacone', [VACONE], [2]],
      ['castro', ['075096', '016065'], [0]],
      ['sant', ['001255'], [1, 2]],
    ]
    for (const [text, expected, groups] of cases) {
      const { fetch, gazetteer } = await open({ fullLoadBytes: 1 })
      const places = await gazetteer.search(text)
      expect(ids(places), text).toEqual(expected)
      expect(groupsRead(fetch), text).toEqual(groups)
    }
  })

  it('labels homonyms and other-language names as in the whole file', async () => {
    const { gazetteer } = await open({ fullLoadBytes: 1 })
    expect((await gazetteer.search('castro')).map((p) => p.label)).toEqual([
      'Castro (Lecce)',
      'Castro (Bergamo)',
    ])
    expect((await gazetteer.search('aldein'))[0]).toMatchObject({
      featureId: '021001',
      label: 'Aldein (Aldino)',
      rank: { matchClass: 'exact' },
    })
    expect((await gazetteer.search('sant’ambrogio'))[0]).toMatchObject({
      featureId: '001255',
      label: "Sant'Ambrogio di Torino",
    })
  })

  it('names a comune by the alternate it matched when its primary row was not read', async () => {
    // "sant ambrogio" sorts in group 1, the primary "sant'ambrogio" in group 2,
    // which cannot hold the prefix and so is not read.
    const { fetch, gazetteer } = await open({ fullLoadBytes: 1 })
    const places = await gazetteer.search('sant ambrogio')
    expect(ids(places)).toEqual(['001255'])
    expect(places[0]).toMatchObject({
      name: 'Sant Ambrogio di Torino',
      label: 'Sant Ambrogio di Torino',
    })
    expect(groupsRead(fetch)).toEqual([1])
  })

  it('tries no word prefix, substring or typo without a prominent asset', async () => {
    // Statistics are conservative: "vacnoe" sorts inside group 2, which is read and holds Vacone.
    const { fetch, gazetteer } = await open({ fullLoadBytes: 1 })
    expect(await gazetteer.search('vacnoe')).toEqual([])
    expect(groupsRead(fetch)).toEqual([2])
    expect(await gazetteer.search('ambrogio')).toEqual([])
    expect(await gazetteer.search('bianca')).toEqual([])
    // Group 2 holds "sant'ambrogio di torino" and group 1 "roccabianca", "roma":
    // read, but a later word or the middle of a name is not a match by range.
    expect(await gazetteer.search('torino')).toEqual([])
    expect(await gazetteer.search('o')).toEqual([])
    expect(groupsRead(fetch)).toEqual([0, 1, 2])
  })

  it('makes no request for a prefix whose groups were read before', async () => {
    const { fetch, gazetteer } = await open({ fullLoadBytes: 1 })
    await gazetteer.search('va')
    const after = fetch.requests
    await gazetteer.search('vac')
    await gazetteer.search('vacone')
    expect(fetch.requests).toBe(after)
  })

  it('gets a comune by code', async () => {
    const { gazetteer } = await open({ fullLoadBytes: 1 })
    expect(await gazetteer.get('001255')).toMatchObject({
      featureId: '001255',
      name: "Sant'Ambrogio di Torino",
      label: "Sant'Ambrogio di Torino",
      parentName: 'Torino',
    })
    expect(await gazetteer.get('999999')).toBeUndefined()
  })
})

describe('openGazetteer, with a prominent asset', () => {
  it('corrects typos over the prominent asset when the main one is read by range', async () => {
    const root = await withProminentAsset()
    const fetch = fileFetch(root)
    const prominent = `${ORIGIN}gazetteer/2026-11-02/prominent.parquet`
    const { gazetteer } = await open({ fetch, fullLoadBytes: 1 })

    expect(ids(await gazetteer.search('vac'))).toEqual([VACONE])
    expect(fetch.log.filter((r) => r.url === prominent)).toEqual([])

    const places = await gazetteer.search('vacnoe')
    expect(places[0]).toMatchObject({ featureId: VACONE, rank: { matchClass: 'fuzzy' } })
    expect(groupsRead(fetch, prominent)).toEqual([0, 1, 2])
  })

  it('searches the main asset when it is small enough to load whole', async () => {
    const root = await withProminentAsset()
    const fetch = fileFetch(root)
    const prominent = `${ORIGIN}gazetteer/2026-11-02/prominent.parquet`
    const { gazetteer } = await open({ fetch })
    expect((await gazetteer.search('vacnoe'))[0]!.featureId).toBe(VACONE)
    expect((await gazetteer.search('bianca'))[0]!.featureId).toBe('034030')
    expect(fetch.log.filter((r) => r.url === prominent)).toEqual([])
  })

  it('does not load a large file whole when its only index asset is prominent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'geocoder-gazetteer-'))
    await cp(ROOT, root, { recursive: true })
    const path = join(root, 'gazetteer', 'collection.json')
    const collection = JSON.parse(await readFile(path, 'utf8'))
    collection.assets.index.roles = ['data', 'gazetteer-index', 'prominent']
    await writeFile(path, JSON.stringify(collection))
    const { fetch, gazetteer } = await open({ fetch: fileFetch(root), fullLoadBytes: 1 })
    expect(await gazetteer.search('vacnoe')).toEqual([])
    expect(groupsRead(fetch)).toEqual([2])
  })
})

describe('the ./gazetteer entry point', () => {
  it('imports no address or geocoder code', async () => {
    const src = fileURLToPath(new URL('../src/', import.meta.url))
    const seen = new Set<string>()
    const visit = async (file: string) => {
      if (seen.has(file)) return
      seen.add(file)
      const text = await readFile(join(src, `${file}.ts`), 'utf8')
      for (const m of text.matchAll(/from '\.\/([\w-]+)\.js'/g)) await visit(m[1]!)
    }
    await visit('gazetteer-entry')
    expect(seen.has('gazetteer')).toBe(true)
    for (const file of seen) expect(file).not.toMatch(/^(addresses|geocoder|index)/)
  })
})
