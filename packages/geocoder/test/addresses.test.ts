import { readFileSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parquetMetadata, parquetReadObjects } from 'hyparquet'
import { describe, expect, it, vi } from 'vitest'
import {
  classifyStreet,
  fuzzyStreet,
  mergeByRank,
  numberResults,
  streetQuery,
} from '../src/addresses'
import {
  openAddresses,
  type Address,
  type MatchClass,
  type Rank,
  type Street,
} from '../src/addresses-entry'
import { compressors } from '../src/parquet'
import { matchWords } from '../src/fuzzy'
import { fileFetch, type FileFetch } from './helpers/fileFetch'
import { fileLayout } from './helpers/layout'

// The typo matching runs through matchWords; a spy that calls it through shows when it runs.
vi.mock('../src/fuzzy', { spy: true })

const ROOT = fileURLToPath(new URL('./fixtures/data/', import.meta.url))
// The same address index built from Vacone alone, as one comune would publish it.
const ONE_COMUNE_ROOT = fileURLToPath(new URL('./fixtures/vacone/', import.meta.url))
// A few streets of other comuni, for cases the main fixture lacks.
const EDGE_CASES_ROOT = fileURLToPath(new URL('./fixtures/edge-cases/', import.meta.url))
const ORIGIN = 'http://fixtures.test/'
const URL_ = `${ORIGIN}indirizzi-index/collection.json`
const VIE = `${ORIGIN}indirizzi-index/2026-11-02/vie.parquet`
const CIVICI_PATH = 'indirizzi-index/2026-11-02/civici.parquet'
const CIVICI = `${ORIGIN}${CIVICI_PATH}`

const VACONE = '057072'
const ROCCABIANCA = '034030'
const SAVONA = '009056'
const ENNA = '086009'
const ROMA = '058091'
const ALDINO = '021001'

const civiciBytes = readFileSync(join(ROOT, CIVICI_PATH))
const civiciBuffer = civiciBytes.buffer.slice(
  civiciBytes.byteOffset,
  civiciBytes.byteOffset + civiciBytes.length,
)
const civiciMetadata = parquetMetadata(civiciBuffer)

/** The byte span of each row group of the fixture access points, from its column chunks. */
const groupSpans = civiciMetadata.row_groups.map((group) => {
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

/** The access-point row groups whose bytes the requests touched, footer read left out. */
function groupsRead(fetch: FileFetch): number[] {
  const touched = new Set<number>()
  for (const record of fetch.log) {
    const m = /^bytes=(\d+)-(\d+)$/.exec(record.range ?? '')
    if (record.url !== CIVICI || !m) continue
    const start = Number(m[1])
    const end = Number(m[2]) + 1
    groupSpans.forEach((span, g) => {
      if (start < span.end && span.start < end) touched.add(g)
    })
  }
  return [...touched].sort((a, b) => a - b)
}

/** The access-point row groups that hold rows of one street. */
async function groupsHolding(code: string, streetId: number): Promise<number[]> {
  const rows = await parquetReadObjects({
    file: civiciBuffer,
    columns: ['codice_istat', 'street_id'],
    compressors,
  })
  const starts: number[] = []
  let total = 0
  for (const group of civiciMetadata.row_groups) {
    starts.push(total)
    total += Number(group.num_rows)
  }
  const holding = new Set<number>()
  rows.forEach((row, i) => {
    if (row.codice_istat !== code || Number(row.street_id) !== streetId) return
    holding.add(starts.findLastIndex((start) => start <= i))
  })
  return [...holding].sort((a, b) => a - b)
}

async function open(root = ROOT) {
  const fetch = fileFetch(root)
  const addresses = await openAddresses({ url: URL_, fetch })
  return { fetch, addresses }
}

const civiciLayout = fileLayout(civiciBytes)

/** The requests for the page index of the access points. */
const pageIndexRequests = (fetch: FileFetch) =>
  fetch.log.filter(
    (r) => r.url === CIVICI && civiciLayout.regionOfRequest(r) === 'page index' && !r.aborted,
  )

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Waits until every request made so far is answered or aborted, and its bytes are read. */
async function settled(fetch: FileFetch) {
  await vi.waitFor(() => expect(fetch.log.filter((r) => !r.status && !r.aborted)).toEqual([]), {
    interval: 2,
  })
  await sleep(10)
}

/** Waits for the background prefetch: the page index of the comune, in two requests. */
async function prefetched(fetch: FileFetch, count = 2) {
  await vi.waitFor(() => expect(pageIndexRequests(fetch)).toHaveLength(count), { interval: 2 })
  await settled(fetch)
}

/** The requests that asked for the same bytes of the same file more than once. */
function repeated(fetch: FileFetch): string[] {
  const seen = new Map<string, number>()
  for (const r of fetch.log.filter((r) => !r.aborted)) {
    seen.set(`${r.url} ${r.range}`, (seen.get(`${r.url} ${r.range}`) ?? 0) + 1)
  }
  return [...seen].filter(([, n]) => n > 1).map(([key, n]) => `${key} x${n}`)
}

/** Runs `work`, then waits a little, and returns the unhandled rejections seen meanwhile. */
async function unhandledDuring(work: () => Promise<void>): Promise<unknown[]> {
  const seen: unknown[] = []
  const listener = (reason: unknown) => seen.push(reason)
  process.on('unhandledRejection', listener)
  try {
    await work()
    await sleep(50)
  } finally {
    process.off('unhandledRejection', listener)
  }
  return seen
}

const labels = (results: { label: string }[]) => results.map((r) => r.label)
const names = (streets: Street[]) => streets.map((s) => s.name)
const words = (name: string) => name.split(' ')

describe('street matching', () => {
  it('classes a name as exact, prefix, word prefixes in order or substring', () => {
    const name = 'via san giovanni'
    const classOf = (text: string) => classifyStreet(streetQuery(text), name)
    expect(classOf('via san giovanni')).toBe('exact')
    expect(classOf('via san gi')).toBe('prefix')
    expect(classOf('san giov')).toBe('wordPrefix')
    // Each word the start of a later name word, in order, with a word skipped.
    expect(classOf('via giov')).toBe('wordPrefix')
    expect(classOf('an giov')).toBe('substring')
    expect(classOf('giovanni san')).toBeUndefined()
    expect(classOf('san giovnani')).toBeUndefined()
  })

  it('counts the errors of a typo in the similarity of a fuzzy match', () => {
    // 1 error over 11 letters.
    expect(fuzzyStreet(streetQuery('san giovnani'), words('via san giovanni'))).toEqual({
      matchClass: 'fuzzy',
      similarity: 1 - 1 / 11,
    })
    expect(fuzzyStreet(streetQuery('san giovnani'), words('via san silvestro'))).toBeUndefined()
  })

  it('corrects the street type of the first word, at the cost of one error', () => {
    expect(fuzzyStreet(streetQuery('vai roma'), words('via roma'))).toEqual({
      matchClass: 'fuzzy',
      similarity: 1 - 1 / 7,
    })
    expect(fuzzyStreet(streetQuery('vai roma'), words('piazza roma'))).toBeUndefined()
  })

  it('keeps a first word that is a word of the name: "valle" does not become "calle"', () => {
    // "valle" is one error from the type "calle". Taken as a type it would
    // cost two more errors; kept, the only error is in "rmoa".
    expect(fuzzyStreet(streetQuery('valle rmoa'), words('via valle roma'))).toEqual({
      matchClass: 'fuzzy',
      similarity: 1 - 1 / 9,
    })
  })

  it('merges the street readings into the addresses by compareRank, keeping the address order', () => {
    const street = (label: string, matchClass: MatchClass) =>
      ({ type: 'street', label, streetId: 1, rank: { matchClass } }) as Street
    const address = (label: string, matchClass: MatchClass, id: number) =>
      ({ type: 'address', label, id, rank: { matchClass } }) as Address
    const merged = mergeByRank(
      [street('STRADA LUNGA 10', 'wordPrefix'), street('VIA 10 MAGGIO', 'substring')],
      [
        address('VIA ROMA 1', 'wordPrefix', 1),
        address('VIA DEI GIARDINI PUBBLICI 1', 'wordPrefix', 2),
        address('VIA PO 3', 'prefix', 3),
        address('VIA ROMA 2', 'fuzzy', 4),
      ],
    )
    // Same class: the shorter label first, as compareRank orders names.
    expect(merged.map((r) => r.label)).toEqual([
      'VIA ROMA 1',
      'STRADA LUNGA 10',
      'VIA DEI GIARDINI PUBBLICI 1',
      'VIA PO 3',
      'VIA 10 MAGGIO',
      'VIA ROMA 2',
    ])
  })

  it('lists the numbers of a corrected street after all the others', () => {
    // As in Roma for "via del corso 12": VIA DEL CONSOLATO is one typo away.
    type Match = Parameters<typeof numberResults>[0][number]
    const match = (id: number, name: string, rank: Rank): Match => ({
      row: { codiceIstat: '058091', comune: 'Roma', streetId: id, name } as Match['row'],
      rank,
      count: 10,
      name,
      id,
    })
    const point = (id: number, number: number) => ({
      id,
      number,
      suffix: null,
      specificita: null,
      metrico: null,
      outOfBounds: false,
      point: [12.48, 41.9] as [number, number],
    })
    const corso = match(1, 'VIA DEL CORSO', { matchClass: 'exact' })
    const consolato = match(2, 'VIA DEL CONSOLATO', { matchClass: 'fuzzy', similarity: 0.91 })
    const byStreet = new Map([
      [1, [point(10, 12), point(11, 120)]],
      [2, [point(20, 12)]],
    ])
    const found = numberResults(
      [corso, consolato],
      byStreet,
      { street: 'via del corso', number: 12 },
      new Map(),
      10,
    )
    expect(found.map((a) => [a.label, a.rank.matchClass])).toEqual([
      ['VIA DEL CORSO 12', 'exact'],
      ['VIA DEL CORSO 120', 'prefix'],
      ['VIA DEL CONSOLATO 12', 'fuzzy'],
    ])
  })

  it('keeps the numbers of two streets whose labels coincide', () => {
    // One street found by an other-language name that another street has as
    // its own: the primary names differ, so no qualifier sets the labels apart.
    type Match = Parameters<typeof numberResults>[0][number]
    type Points = Parameters<typeof numberResults>[1]
    const match = (id: number): Match => ({
      row: { codiceIstat: '021001', comune: null, streetId: id, name: 'GEAR' } as Match['row'],
      rank: { matchClass: 'exact' },
      count: 1,
      name: 'GEAR',
      id,
    })
    const point = (id: number) => ({
      id,
      number: 5,
      suffix: null,
      specificita: null,
      metrico: null,
      outOfBounds: false,
      point: [11, 46] as [number, number],
    })
    const byStreet: Points = new Map([
      [1, [point(10)]],
      [2, [point(20)]],
    ])
    const found = numberResults(
      [match(1), match(2)],
      byStreet,
      { street: 'gear', number: 5 },
      new Map(),
      10,
    )
    expect(found.map((a) => [a.streetId, a.id, a.label])).toEqual([
      [1, 10, 'GEAR 5'],
      [2, 20, 'GEAR 5'],
    ])
  })
})

describe('streets', () => {
  it('finds the three SAN GIOVANNI streets of Vacone by word prefix, VIA first', async () => {
    const { addresses } = await open()
    const found = await addresses.streets(VACONE, 'san giov')
    expect(found).toHaveLength(3)
    expect(found[0]).toEqual({
      type: 'street',
      codiceIstat: VACONE,
      comune: 'Vacone',
      streetId: 468312,
      name: 'VIA SAN GIOVANNI',
      label: 'VIA SAN GIOVANNI',
      numbers: 53,
      numberMin: 1,
      numberMax: 54,
      bbox: expect.any(Array),
      score: 0.6,
      rank: { matchClass: 'wordPrefix' },
    })
    const [xmin, ymin, xmax, ymax] = found[0]!.bbox
    expect(xmin).toBeGreaterThan(12)
    expect(xmin).toBeLessThanOrEqual(xmax)
    expect(ymin).toBeLessThanOrEqual(ymax)
    // Same class: the street with more numbers first (6 and 4).
    expect(names(found.slice(1))).toEqual(['PIAZZA SAN GIOVANNI', 'VICOLO SAN GIOVANNI'])
  })

  it('puts the street with more numbers before a shorter name that matched as well', async () => {
    const { addresses } = await open()
    const found = await addresses.streets(SAVONA, 'via')
    expect(found.map((s) => [s.name, s.numbers, s.rank.matchClass])).toEqual([
      ['VIA NIZZA', 400, 'prefix'],
      ['VIA PIA', 131, 'prefix'],
      ['VIA ALBA', 10, 'prefix'],
    ])
  })

  it('finds VIA SAN GIOVANNI from swapped letters, marked fuzzy', async () => {
    const { addresses } = await open()
    const [first] = await addresses.streets(VACONE, 'san giovnani')
    expect(first).toMatchObject({ streetId: 468312, name: 'VIA SAN GIOVANNI' })
    expect(first!.rank).toEqual({ matchClass: 'fuzzy', similarity: 1 - 1 / 11 })
    expect(first!.score).toBeLessThan(0.4)
  })

  it('finds VIA SAN GIOVANNI from a mistyped street type', async () => {
    const { addresses } = await open()
    const [first] = await addresses.streets(VACONE, 'vai san giovanni')
    expect(first).toMatchObject({ streetId: 468312, rank: { matchClass: 'fuzzy' } })
  })

  it.each([
    'liberta',
    'libertà',
    'LIBERTÀ',
    "della liberta'",
    'della liberta’',
    'v. della libertà',
  ])("finds VIA DELLA LIBERTA' from %s", async (text) => {
    const { addresses } = await open()
    const [first] = await addresses.streets(VACONE, text)
    expect(first).toMatchObject({ streetId: 468301, name: "VIA DELLA LIBERTA'" })
  })

  it('finds the SS spelling of a street typed with ß', async () => {
    const { addresses } = await open()
    const [hofer] = await addresses.streets(ALDINO, 'Andreas-Hofer-Straße')
    expect(hofer).toMatchObject({ name: 'ANDREAS-HOFER-STRASSE', rank: { matchClass: 'exact' } })
    const [grosso] = await addresses.streets(VACONE, 'Groß')
    expect(grosso).toMatchObject({ name: 'VIA SASSO GROSSO', rank: { matchClass: 'wordPrefix' } })
  })

  it('tries typos only when the other classes found fewer streets than the limit', async () => {
    const { addresses } = await open()
    await addresses.streets(VACONE, 'via')
    vi.mocked(matchWords).mockClear()
    // More than ten streets of Vacone start with VIA.
    expect(await addresses.streets(VACONE, 'via')).toHaveLength(10)
    expect(matchWords).not.toHaveBeenCalled()
    // One street has the word VILLA, fewer than the limit: typos are tried too.
    const villa = await addresses.streets(VACONE, 'villa')
    expect(matchWords).toHaveBeenCalled()
    expect(villa.map((s) => s.rank.matchClass)).toEqual(['wordPrefix', 'fuzzy'])
  })

  it('lists a street found by a typo after those found otherwise', async () => {
    const { addresses } = await open()
    const found = await addresses.streets(VACONE, 'villa')
    expect(names(found)).toEqual(['VIA VILLA DI ORAZIO', 'STRADA VILLIANO'])
    expect(found.map((s) => s.rank.matchClass)).toEqual(['wordPrefix', 'fuzzy'])
  })

  it('does not read a name word that looks like a street type as one', async () => {
    const { addresses } = await open()
    const [first] = await addresses.streets(VACONE, 'colle')
    expect(first).toMatchObject({ name: 'VIA DEL COLLE', rank: { matchClass: 'wordPrefix' } })
  })

  it('gives one street per street id, with the name of its row that matched best', async () => {
    const { addresses } = await open()
    // "bader" is a word prefix of VIA BADER and a prefix of its German name.
    const found = await addresses.streets(ALDINO, 'bader')
    expect(found.map((s) => s.streetId)).toEqual([1210567])
    expect(found[0]).toMatchObject({ name: 'BADERWEG', label: 'BADERWEG', numbers: 12 })
    const [italian] = await addresses.streets(ALDINO, 'via bader')
    expect(italian).toMatchObject({ streetId: 1210567, name: 'VIA BADER' })
  })

  it('adds the range of numbers to the labels of two streets with the same name', async () => {
    const { addresses } = await open()
    // 807372 has 21 numbers, 807351 has 11, so it comes first.
    const found = await addresses.streets(ROCCABIANCA, 'san rocco')
    expect(found.map((s) => [s.streetId, s.label])).toEqual([
      [807372, 'STRADA SAN ROCCO (1–30)'],
      [807351, 'STRADA SAN ROCCO (1–22)'],
      [807350, 'STRADELLO SAN ROCCO'],
    ])
    expect(found[1]).toMatchObject({ name: 'STRADA SAN ROCCO', numberMin: 1, numberMax: 22 })
    // The same holds when the two come by a typo, after a street found otherwise.
    const rocca = await addresses.streets(ROCCABIANCA, 'rocca')
    expect(labels(rocca)).toEqual([
      'VIALE ROCCA',
      'STRADA SAN ROCCO (1–30)',
      'STRADA SAN ROCCO (1–22)',
      'STRADELLO SAN ROCCO',
    ])
  })

  it('counts both streets of a name before the limit, so the one shown keeps its range', async () => {
    const { addresses } = await open()
    const found = await addresses.streets(ROCCABIANCA, 'strada san rocco', { limit: 1 })
    expect(labels(found)).toEqual(['STRADA SAN ROCCO (1–30)'])
  })

  it('answers a street type alone with the streets of that type (Review Focus 3)', async () => {
    const { addresses } = await open()
    const found = await addresses.streets(VACONE, 'via')
    expect(found).toHaveLength(10)
    for (const street of found) {
      expect(street.name).toMatch(/^VIA /)
      expect(street.rank.matchClass).toBe('prefix')
    }
  })

  it('returns nothing, with no request, for text that folds to nothing or a limit of 0', async () => {
    const { fetch, addresses } = await open()
    const before = fetch.requests
    expect(await addresses.streets(VACONE, ' ’ . ')).toEqual([])
    expect(await addresses.streets(VACONE, 'san', { limit: 0 })).toEqual([])
    expect(fetch.requests).toBe(before)
  })

  it('returns nothing for a comune the index does not hold', async () => {
    const { addresses } = await open()
    expect(await addresses.streets('099999', 'via')).toEqual([])
  })

  it('returns fresh objects, so a caller can change them', async () => {
    const { addresses } = await open()
    const [first] = await addresses.streets(VACONE, 'san giov')
    first!.bbox[0] = 0
    first!.rank.matchClass = 'fuzzy'
    const [again] = await addresses.streets(VACONE, 'san giov')
    expect(again!.bbox[0]).not.toBe(0)
    expect(again!.rank.matchClass).toBe('wordPrefix')
  })
})

describe('suggest', () => {
  it('lists streets only when the text has no number', async () => {
    const { addresses } = await open()
    const found = await addresses.suggest(VACONE, 'san giovanni')
    expect(found.map((r) => r.type)).toEqual(['street', 'street', 'street'])
    expect(found[0]).toMatchObject({ streetId: 468312, label: 'VIA SAN GIOVANNI' })
  })

  it('lists the numbers when the text has one: equal first, then longer ones, then the nearest', async () => {
    const { addresses } = await open()
    const found = (await addresses.suggest(VACONE, 'san giovanni 1', { limit: 20 })) as Address[]
    expect(found[0]).toEqual({
      type: 'address',
      codiceIstat: VACONE,
      comune: 'Vacone',
      streetId: 468312,
      street: 'VIA SAN GIOVANNI',
      id: 26594833,
      number: 1,
      suffix: null,
      specificita: null,
      metrico: null,
      outOfBounds: false,
      point: [expect.any(Number), expect.any(Number)],
      label: 'VIA SAN GIOVANNI 1',
      score: 0.6,
      rank: { matchClass: 'wordPrefix' },
    })
    expect(labels(found)).toEqual([
      'VIA SAN GIOVANNI 1',
      'PIAZZA SAN GIOVANNI 1',
      ...[10, 11, 12, 13, 14, 15, 16, 17, 18, 19].map((n) => `VIA SAN GIOVANNI ${n}`),
      // VICOLO SAN GIOVANNI has no 1 and no number starting with 1.
      'VICOLO SAN GIOVANNI 2',
    ])
    expect(found.filter((a) => a.alternative).map((a) => a.label)).toEqual([
      'VICOLO SAN GIOVANNI 2',
    ])
    expect(found.at(-1)!.rank.matchClass).toBe('fuzzy')
  })

  it('reads the numbers of the streets of the best class only', async () => {
    // "rocca" is a word of VIALE ROCCA (807346) and one typo from the three SAN ROCCO streets.
    const { fetch, addresses } = await open()
    const found = (await addresses.suggest(ROCCABIANCA, 'rocca 1')) as Address[]
    expect(found.length).toBeGreaterThan(0)
    expect(found.every((a) => a.streetId === 807346)).toBe(true)
    // The same row groups as reading VIALE ROCCA alone.
    const alone = await open()
    await alone.addresses.lookup({ codiceIstat: ROCCABIANCA, streetId: 807346 })
    expect(groupsRead(fetch)).toEqual(groupsRead(alone.fetch))
    // VIALE ROCCA has no 1: its numbers that start with 1 come first.
    expect(labels(found).slice(0, 3)).toEqual([
      'VIALE ROCCA 11',
      'VIALE ROCCA 13',
      'VIALE ROCCA 15',
    ])
  })

  it('tries no typo for a number on a street found by name', async () => {
    const { addresses } = await open()
    await addresses.suggest(VACONE, 'via san giovanni 1')
    vi.mocked(matchWords).mockClear()
    const [first] = await addresses.suggest(VACONE, 'via san giovanni 1')
    expect(first).toMatchObject({ label: 'VIA SAN GIOVANNI 1', rank: { matchClass: 'exact' } })
    expect(matchWords).not.toHaveBeenCalled()
  })

  it('ranks a longer number no better than a prefix match', async () => {
    const { addresses } = await open()
    const [one, ten] = await addresses.suggest(VACONE, 'via san giovanni 1')
    expect(one).toMatchObject({ label: 'VIA SAN GIOVANNI 1', rank: { matchClass: 'exact' } })
    expect(ten).toMatchObject({ label: 'VIA SAN GIOVANNI 10', rank: { matchClass: 'prefix' } })
    expect(ten!.score).toBeLessThan(one!.score)
  })

  it('keeps to the limit', async () => {
    const { addresses } = await open()
    expect(await addresses.suggest(VACONE, 'san giovanni 1', { limit: 3 })).toHaveLength(3)
    expect(await addresses.suggest(VACONE, 'san giovanni 1')).toHaveLength(10)
  })

  it.each(['della liberta 12a', 'della libertà 12 A', 'della liberta 12/a'])(
    'finds a number with its suffix: %s',
    async (text) => {
      const { addresses } = await open()
      const found = (await addresses.suggest(VACONE, text)) as Address[]
      expect(labels(found)).toEqual(["VIA DELLA LIBERTA' 12/A"])
      expect(found[0]).toMatchObject({ id: 26586707, number: 12, suffix: 'A' })
    },
  )

  it('puts the plain number before the one with a suffix', async () => {
    const { addresses } = await open()
    const found = await addresses.suggest(VACONE, 'della liberta 12')
    expect(labels(found)).toEqual(["VIA DELLA LIBERTA' 12", "VIA DELLA LIBERTA' 12/A"])
  })

  it.each(['nizza 10r', 'nizza 10 rosso', 'via nizza 10 R'])(
    'finds a red number, with the value the source gives: %s',
    async (text) => {
      const { addresses } = await open()
      const found = (await addresses.suggest(SAVONA, text)) as Address[]
      expect(labels(found)).toEqual(['VIA NIZZA 10 rosso'])
      expect(found[0]).toMatchObject({ id: 421974, number: 10, suffix: null, specificita: 'ROSSO' })
    },
  )

  it('lists black before red and plain before suffixed, then the longer numbers', async () => {
    const { addresses } = await open()
    const found = await addresses.suggest(SAVONA, 'nizza 9')
    expect(labels(found)).toEqual([
      'VIA NIZZA 9',
      'VIA NIZZA 9 rosso',
      'VIA NIZZA 9/A',
      'VIA NIZZA 9/A rosso',
      'VIA NIZZA 90',
      'VIA NIZZA 91',
      'VIA NIZZA 92',
      'VIA NIZZA 93 rosso',
      'VIA NIZZA 94',
      'VIA NIZZA 95 rosso',
    ])
  })

  it('finds a kilometre mark after "km", whole or begun', async () => {
    const { addresses } = await open()
    for (const text of ['trazzera regia km 8346', 'trazzera km 83']) {
      const found = (await addresses.suggest(ENNA, text)) as Address[]
      expect(labels(found)).toEqual(['TRAZZERA REGIA ENNA PIAZZA ARMERINA MIRABELLA km 8346'])
      expect(found[0]).toMatchObject({ id: 32932719, number: null, metrico: '8346' })
    }
  })

  it('shows one entry per label, the first access point', async () => {
    const { addresses } = await open()
    const found = (await addresses.suggest(ENNA, 'cerami 1')) as Address[]
    expect(labels(found)).toEqual(['VIA CERAMI 1'])
    expect(found[0]!.id).toBe(2075673)
  })

  it('offers the nearest numbers of each STRADA SAN ROCCO, told apart by range (Review Focus 4)', async () => {
    const { addresses } = await open()
    const missing = (await addresses.suggest(ROCCABIANCA, 'strada san rocco 99')) as Address[]
    expect(labels(missing)).toEqual(['STRADA SAN ROCCO 30 (1–30)', 'STRADA SAN ROCCO 22 (1–22)'])
    expect(missing.map((a) => [a.streetId, a.alternative])).toEqual([
      [807372, true],
      [807351, true],
    ])
    // 8 is the next number above 7 on both streets.
    const seven = await addresses.suggest(ROCCABIANCA, 'strada san rocco 7')
    expect(labels(seven)).toEqual([
      'STRADA SAN ROCCO 6 (1–30)',
      'STRADA SAN ROCCO 8 (1–30)',
      'STRADA SAN ROCCO 5 (1–22)',
      'STRADA SAN ROCCO 8 (1–22)',
    ])
  })

  it('finds a street whose name ends in a number from its whole name', async () => {
    const { addresses } = await open()
    const found = await addresses.suggest(VACONE, 'strada statale 313')
    expect(found[0]).toMatchObject({
      type: 'street',
      streetId: 468320,
      label: 'STRADA STATALE 313',
      rank: { matchClass: 'exact' },
    })
    // The number reading still runs: 313 is no number of the street, so its nearest one follows.
    expect(found.map((r) => [r.type, r.label])).toEqual([
      ['street', 'STRADA STATALE 313'],
      ['address', 'STRADA STATALE 313 14'],
    ])
  })

  it('finds a number on a street whose name ends in a number', async () => {
    const { addresses } = await open()
    const found = await addresses.suggest(VACONE, 'strada statale 313 10')
    expect(found[0]).toMatchObject({
      type: 'address',
      streetId: 468320,
      number: 10,
      label: 'STRADA STATALE 313 10',
      rank: { matchClass: 'exact' },
    })
    expect(found.every((r) => r.type === 'address')).toBe(true)
  })

  it('still lists the typed number first when the whole text names no street', async () => {
    const { addresses } = await open()
    const found = await addresses.suggest(VACONE, 'via della liberta 12')
    expect(labels(found)).toEqual(["VIA DELLA LIBERTA' 12", "VIA DELLA LIBERTA' 12/A"])
  })

  it('places a street named by the whole text among the numbers by its class', async () => {
    const { addresses } = await open()
    // "strada" is a prefix of both STRADA streets, which have the numbers;
    // "strada 1" names STRADA PROVINCIALE 188 only by word prefix.
    const found = await addresses.suggest('001255', 'strada 1')
    expect(found.map((r) => [r.type, r.label, r.rank.matchClass])).toEqual([
      ['address', 'STRADA PROVINCIALE 188 AVIGLIANA VALGIOIE 1', 'prefix'],
      ['street', 'STRADA PROVINCIALE 188 AVIGLIANA VALGIOIE', 'wordPrefix'],
      ['address', 'STRADA ANTICA DI FRANCIA 5', 'fuzzy'],
    ])
  })

  it('never lists a street twice, and keeps to the limit with both readings', async () => {
    const { addresses } = await open()
    const found = await addresses.suggest(VACONE, 'strada statale 31', { limit: 20 })
    const streets = found.filter((r): r is Street => r.type === 'street')
    expect(streets.map((s) => s.streetId)).toEqual([468320])
    expect(await addresses.suggest(VACONE, 'strada statale 313', { limit: 1 })).toHaveLength(1)
  })

  it('does not repeat as an alternative a number already listed', async () => {
    const { addresses } = await open()
    // The only number of the street is 25: it starts with the typed 2 and is also the next above it.
    const found = (await addresses.suggest(ROMA, 'fori imperiali 2')) as Address[]
    expect(labels(found)).toEqual(['VIA DEI FORI IMPERIALI 25'])
    expect(found[0]!.alternative).toBeUndefined()
  })

  it('offers the typed number itself when it exists without the colour or suffix asked', async () => {
    const { addresses } = await open()
    const found = (await addresses.suggest(VACONE, 'via san giovanni 1 rosso')) as Address[]
    expect(labels(found)).toEqual(['VIA SAN GIOVANNI 1'])
    expect(found[0]!.alternative).toBe(true)
  })

  it('answers a street type alone and a number alone without throwing (Review Focus 3)', async () => {
    const { addresses } = await open()
    const via = await addresses.suggest(VACONE, 'via')
    expect(via).toHaveLength(10)
    expect(via.every((r) => r.type === 'street')).toBe(true)
    expect(await addresses.suggest(VACONE, '15')).toEqual([])
    const via15 = await addresses.suggest(VACONE, 'via 15')
    expect(via15.length).toBeGreaterThan(0)
    expect(via15.every((r) => r.type === 'address')).toBe(true)
  })

  it('marks an access point that ANNCSU places outside its comune', async () => {
    const { addresses } = await open()
    const [two] = (await addresses.suggest(ENNA, 'valguarnera 2')) as Address[]
    expect(two).toMatchObject({ id: 2096318, number: 2, outOfBounds: true })
    const [four] = (await addresses.suggest(ENNA, 'valguarnera 4')) as Address[]
    expect(four).toMatchObject({ number: 4, outOfBounds: false })
  })

  it('rejects with the AbortError when aborted before it starts', async () => {
    const { addresses } = await open()
    const controller = new AbortController()
    controller.abort()
    await expect(
      addresses.suggest(VACONE, 'san giovanni 1', { signal: controller.signal }),
    ).rejects.toBe(controller.signal.reason)
  })

  it('rejects a search aborted after it started, even when it needs no request', async () => {
    const { addresses } = await open()
    await addresses.suggest(VACONE, 'san giovanni 1')
    for (const text of ['san giovanni 12', 'san giov']) {
      const controller = new AbortController()
      const pending = addresses.suggest(VACONE, text, { signal: controller.signal })
      controller.abort()
      await expect(pending).rejects.toBe(controller.signal.reason)
    }
  })
})

describe('typing a house number', () => {
  it.each(['via fratelli cervi 10/1', 'via fratelli cervi 10 / 1'])(
    'finds a suffix of digits, as the label prints it: %s',
    async (text) => {
      const { addresses } = await open()
      const found = (await addresses.suggest('001255', text)) as Address[]
      expect(found[0]).toMatchObject({ label: 'VIA FRATELLI CERVI 10/1', number: 10, suffix: '1' })
    },
  )

  it.each([
    'via san giovanni 1/',
    'via san giovanni 1 /',
    'via san giovanni 1 ro',
    'via san giovanni 1 ross',
    'via san giovanni 1 bi',
    'via san giovanni 1 te',
    'via san giovanni 1ro',
  ])('keeps the list of the number while its tail is being typed: %s', async (text) => {
    const { addresses } = await open()
    const expected = labels(await addresses.suggest(VACONE, 'via san giovanni 1'))
    expect(expected[0]).toBe('VIA SAN GIOVANNI 1')
    expect(labels(await addresses.suggest(VACONE, text))).toEqual(expected)
  })

  it('keeps the streets while "km" waits for its digits', async () => {
    const { addresses } = await open()
    const expected = labels(await addresses.suggest(VACONE, 'via san giovanni'))
    expect(expected[0]).toBe('VIA SAN GIOVANNI')
    expect(labels(await addresses.suggest(VACONE, 'via san giovanni km'))).toEqual(expected)
  })

  it('reads a single letter after the number as a suffix or red mark, never an empty list', async () => {
    const { addresses } = await open()
    for (const text of ['via san giovanni 1 b', 'via san giovanni 1 r']) {
      const [first] = (await addresses.suggest(VACONE, text)) as Address[]
      // VIA SAN GIOVANNI has no 1/B and no red 1: the 1 it has is offered.
      expect(first).toMatchObject({ label: 'VIA SAN GIOVANNI 1', alternative: true })
    }
  })

  it('orders suffixes of digits by their value: 14/2 before 14/11', async () => {
    const { addresses } = await open(EDGE_CASES_ROOT)
    const found = await addresses.suggest('009029', 'via del pora 14')
    expect(labels(found)).toEqual([
      'VIA DEL PORA 14',
      ...[2, 3, 5, 6, 7, 8, 11, 12].map((suffix) => `VIA DEL PORA 14/${suffix}`),
    ])
  })
})

describe('same-name streets that their ranges cannot tell apart', () => {
  it('numbers two streets of one name with the same range', async () => {
    const { addresses } = await open(EDGE_CASES_ROOT)
    const found = await addresses.streets('066056', 'via pernice')
    expect(found.map((s) => [s.streetId, s.label])).toEqual([
      [1255877, 'VIA PERNICE (2–2, #1)'],
      [1255989, 'VIA PERNICE (2–2, #2)'],
    ])
  })

  it('lists the number on both, two places a shared label would have merged', async () => {
    const { addresses } = await open(EDGE_CASES_ROOT)
    const found = (await addresses.suggest('066056', 'via pernice 2')) as Address[]
    expect(found.map((a) => [a.streetId, a.id, a.label])).toEqual([
      [1255877, 27135847, 'VIA PERNICE 2 (2–2, #1)'],
      [1255989, 27222392, 'VIA PERNICE 2 (2–2, #2)'],
    ])
    const both = await addresses.lookup({ codiceIstat: '066056', street: 'via pernice', number: 2 })
    expect(both.map((a) => a.label)).toEqual(labels(found))
  })

  it('keeps the range where it tells a street apart, and numbers the one with none', async () => {
    const { addresses } = await open(EDGE_CASES_ROOT)
    const found = await addresses.streets('047024', 'poggio al vento')
    expect(found.map((s) => [s.streetId, s.label])).toEqual([
      [625212, "LOCALITA' POGGIO AL VENTO (1–1)"],
      [1016873, "LOCALITA' POGGIO AL VENTO (#2)"],
    ])
    const [mark] = (await addresses.suggest('047024', 'poggio al vento km 14')) as Address[]
    expect(mark).toMatchObject({ streetId: 1016873, label: "LOCALITA' POGGIO AL VENTO km 14 (#2)" })
  })
})

describe('lookup', () => {
  it('returns every access point with the number, both where two share it', async () => {
    const { addresses } = await open()
    const found = await addresses.lookup({ codiceIstat: ENNA, streetId: 115418, number: 1 })
    expect(found.map((a) => a.id)).toEqual([2075673, 2075674])
    expect(found[0]).toMatchObject({
      type: 'address',
      street: 'VIA CERAMI',
      label: 'VIA CERAMI 1',
      score: 1,
      rank: { matchClass: 'exact' },
    })
    expect(found.some((a) => 'alternative' in a)).toBe(false)
  })

  it('returns every access point of the street when no number is given', async () => {
    const { addresses } = await open()
    const found = await addresses.lookup({ codiceIstat: ENNA, streetId: 115702 })
    expect(found).toHaveLength(8)
    expect(found.filter((a) => a.outOfBounds).map((a) => a.number)).toEqual([2])
  })

  it('finds the streets by name, all of them when two share it', async () => {
    const { addresses } = await open()
    const found = await addresses.lookup({
      codiceIstat: ROCCABIANCA,
      street: 'Strada San Rocco',
      number: 2,
    })
    expect(found.map((a) => [a.streetId, a.label])).toEqual([
      [807351, 'STRADA SAN ROCCO 2 (1–22)'],
      [807372, 'STRADA SAN ROCCO 2/A (1–30)'],
      [807372, 'STRADA SAN ROCCO 2/B (1–30)'],
      [807372, 'STRADA SAN ROCCO 2/C (1–30)'],
      [807372, 'STRADA SAN ROCCO 2 (1–30)'],
    ])
  })

  it('folds the street name as the index does, and filters by suffix', async () => {
    const { addresses } = await open()
    const found = await addresses.lookup({
      codiceIstat: VACONE,
      street: 'Via della Libertà',
      number: 12,
      suffix: 'a',
    })
    expect(found.map((a) => a.id)).toEqual([26586707])
    expect(await addresses.lookup({ codiceIstat: VACONE, street: 'della liberta' })).toEqual([])
  })

  it.each(['R', 'rosso', 'ROSSO'])('matches red numbers asked as %s', async (specificita) => {
    const { addresses } = await open()
    const found = await addresses.lookup({
      codiceIstat: SAVONA,
      streetId: 720648,
      number: 9,
      specificita,
    })
    expect(found.map((a) => a.label)).toEqual(['VIA NIZZA 9/A rosso', 'VIA NIZZA 9 rosso'])
    expect(found.every((a) => a.specificita === 'ROSSO')).toBe(true)
  })

  it('names the street by its primary row given an id, by the row named given a name', async () => {
    const { addresses } = await open()
    const byId = await addresses.lookup({ codiceIstat: ALDINO, streetId: 1210567, number: 1 })
    expect(byId.map((a) => a.label)).toEqual(['VIA BADER 1'])
    const byName = await addresses.lookup({ codiceIstat: ALDINO, street: 'Baderweg', number: 1 })
    expect(byName.map((a) => [a.streetId, a.label])).toEqual([[1210567, 'BADERWEG 1']])
  })

  it('needs a street id or a street name', async () => {
    const { addresses } = await open()
    await expect(addresses.lookup({ codiceIstat: VACONE, number: 1 })).rejects.toThrow(TypeError)
  })
})

describe('comuni', () => {
  it('lists the comune of a one-comune index from the statistics alone', async () => {
    const { fetch, addresses } = await open(ONE_COMUNE_ROOT)
    expect(await addresses.comuni()).toEqual([VACONE])
    // The collection, then the streets footer: no row group.
    expect(fetch.log.map((r) => r.url)).toEqual([URL_, VIE])
  })

  it('reads the codice_istat column where a row group holds several comuni, once', async () => {
    const { fetch, addresses } = await open()
    expect(await addresses.comuni()).toEqual([
      '001255',
      '009056',
      '016065',
      '021001',
      '034030',
      '057072',
      '058091',
      '075096',
      '086009',
    ])
    const before = fetch.requests
    expect(await addresses.comuni()).toHaveLength(9)
    expect(fetch.requests).toBe(before)
  })
})

describe('requests', () => {
  it('answers later searches in the same comune from memory', async () => {
    const { fetch, addresses } = await open()
    await addresses.suggest(VACONE, 'san giovanni 1')
    const before = fetch.requests
    await addresses.suggest(VACONE, 'san giovanni 12')
    await addresses.suggest(VACONE, 'san giov')
    await addresses.streets(VACONE, 'liberta')
    await addresses.lookup({ codiceIstat: VACONE, streetId: 468312, number: 1 })
    expect(fetch.requests).toBe(before)
  })

  it("reads Roma's longest street with at most one row group more than hold it", async () => {
    const holding = await groupsHolding(ROMA, 909003)
    expect(holding.length).toBeGreaterThan(1)
    const { fetch, addresses } = await open()
    const found = (await addresses.suggest(ROMA, 'via casilina 1')) as Address[]
    expect(found[0]).toMatchObject({ streetId: 909003, number: 1 })
    const read = groupsRead(fetch)
    expect(holding.every((g) => read.includes(g))).toBe(true)
    expect(read.filter((g) => !holding.includes(g)).length).toBeLessThanOrEqual(1)
  })

  it('reloads the collection once when the files changed on the server', async () => {
    const { fetch, addresses } = await open()
    fetch.reportSize(CIVICI_PATH, civiciBytes.length + 1, 1)
    const [first] = await addresses.suggest(VACONE, 'san giovanni 1')
    expect(first).toMatchObject({ label: 'VIA SAN GIOVANNI 1' })
    expect(fetch.log.filter((r) => r.url === URL_)).toHaveLength(2)
  })
})

describe('reading a street page by page', () => {
  it("returns each street's access points as a full read gives them, in file order (Review Focus 1)", async () => {
    const { addresses } = await open(ONE_COMUNE_ROOT)
    const bytes = readFileSync(join(ONE_COMUNE_ROOT, CIVICI_PATH))
    const all = await parquetReadObjects({
      file: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length),
      columns: ['street_id', 'id'],
      compressors,
    })
    const streetIds = [...new Set(all.map((r) => Number(r.street_id)))]
    // VIA SAN GIOVANNI ends one row group and starts the next.
    expect(streetIds).toContain(468312)
    expect(streetIds.length).toBeGreaterThan(20)
    for (const streetId of streetIds) {
      const found = await addresses.lookup({ codiceIstat: VACONE, streetId })
      const expected = all.filter((r) => Number(r.street_id) === streetId)
      expect(found.map((a) => a.id)).toEqual(expected.map((r) => Number(r.id)))
    }
  })

  it('fetches the page index of the comune in the background once its streets are in', async () => {
    const { fetch, addresses } = await open()
    await addresses.streets(VACONE, 'san giov')
    await prefetched(fetch)
    // The footer of the access points, then their page index: nothing else yet.
    expect(
      fetch.log.filter((r) => r.url === CIVICI).map((r) => civiciLayout.regionOfRequest(r)),
    ).toEqual(['footer', 'page index', 'page index'])
  })

  it('after the prefetch, reads a street with data-page requests only', async () => {
    const { fetch, addresses } = await open()
    await addresses.streets(VACONE, 'san giov')
    await prefetched(fetch)
    const before = fetch.log.length
    const found = await addresses.lookup({ codiceIstat: VACONE, streetId: 468312 })
    expect(found).toHaveLength(53)
    const made = fetch.log.slice(before)
    expect(made.length).toBeGreaterThan(0)
    expect(made.map((r) => [r.url, civiciLayout.regionOfRequest(r)])).toEqual(
      made.map(() => [CIVICI, 'pages']),
    )
  })

  it('lets a number search join the prefetch under way, with each request made once', async () => {
    const { fetch, addresses } = await open()
    fetch.delay = 10
    const found = await addresses.suggest(VACONE, 'via san giovanni 1')
    expect(found[0]).toMatchObject({ label: 'VIA SAN GIOVANNI 1' })
    await settled(fetch)
    expect(pageIndexRequests(fetch)).toHaveLength(2)
    expect(repeated(fetch)).toEqual([])
  })

  it('keeps the prefetch going when the search that started it is aborted (Review Focus 2)', async () => {
    const { fetch, addresses } = await open()
    fetch.delay = 10
    const unhandled = await unhandledDuring(async () => {
      // The user clears the comune while the number search waits for the access points.
      const typing = new AbortController()
      const pending = addresses.suggest(VACONE, 'san giovanni 1', { signal: typing.signal })
      pending.catch(() => {})
      await vi.waitFor(() => expect(fetch.log.some((r) => r.url === CIVICI)).toBe(true), {
        interval: 1,
      })
      typing.abort()
      await expect(pending).rejects.toBe(typing.signal.reason)
      await prefetched(fetch)
    })
    expect(unhandled).toEqual([])
    expect(fetch.log.filter((r) => r.url === CIVICI && r.aborted)).toEqual([])
    const before = fetch.log.length
    await addresses.lookup({ codiceIstat: VACONE, streetId: 468312 })
    expect(fetch.log.slice(before).every((r) => civiciLayout.regionOfRequest(r) === 'pages')).toBe(
      true,
    )
  })

  it('reads nothing twice when a newer comune is chosen during the prefetch (Review Focus 2)', async () => {
    const { fetch, addresses } = await open()
    fetch.delay = 10
    const unhandled = await unhandledDuring(async () => {
      await addresses.streets(VACONE, 'via')
      await addresses.streets(ROMA, 'casilina')
      await prefetched(fetch, 4)
    })
    expect(unhandled).toEqual([])
    expect(repeated(fetch)).toEqual([])
    const before = fetch.log.length
    const found = await addresses.lookup({ codiceIstat: ROMA, streetId: 909003 })
    expect(found).toHaveLength(1938)
    expect(fetch.log.slice(before).every((r) => civiciLayout.regionOfRequest(r) === 'pages')).toBe(
      true,
    )
  })

  it('makes each request once while every keystroke aborts the previous one (Review Focus 2)', async () => {
    const { fetch, addresses } = await open()
    fetch.delay = 15
    const texts = ['s', 'sa', 'san', 'san g', 'san giov', 'san giovanni', 'san giovanni 1']
    const calls: Promise<unknown>[] = []
    let controller: AbortController | undefined
    const unhandled = await unhandledDuring(async () => {
      for (const text of texts) {
        controller?.abort()
        controller = new AbortController()
        const call = addresses.suggest(VACONE, text, { signal: controller.signal })
        call.catch(() => {})
        calls.push(call)
        await sleep(8)
      }
      await Promise.allSettled(calls)
      await settled(fetch)
    })
    expect(unhandled).toEqual([])
    const last = await calls.at(-1)
    expect((last as Address[])[0]).toMatchObject({ label: 'VIA SAN GIOVANNI 1' })
    expect(repeated(fetch)).toEqual([])
  })

  it('ignores a prefetch that fails, and leaves no unhandled rejection', async () => {
    const { fetch, addresses } = await open()
    fetch.respond(CIVICI_PATH, 500)
    const unhandled = await unhandledDuring(async () => {
      expect(await addresses.streets(VACONE, 'san giov')).toHaveLength(3)
      await settled(fetch)
    })
    expect(unhandled).toEqual([])
    expect(fetch.log.filter((r) => r.url === CIVICI).map((r) => r.status)).toEqual([500])
    await expect(addresses.suggest(VACONE, 'san giovanni 1')).rejects.toThrow(/HTTP 500/)
  })

  it('drops the page index of the old file on a stale reload (Review Focus 2)', async () => {
    const { fetch, addresses } = await open()
    await addresses.streets(VACONE, 'san giov')
    await prefetched(fetch)
    fetch.reportSize(CIVICI_PATH, civiciBytes.length + 1, 1)
    const found = await addresses.lookup({ codiceIstat: VACONE, streetId: 468312 })
    expect(found).toHaveLength(53)
    const loads = fetch.log.filter((r) => r.url === URL_)
    expect(loads).toHaveLength(2)
    // The new files' footer and page index were read again, after the reload.
    const reload = fetch.log.indexOf(loads[1]!)
    const after = fetch.log.slice(reload).filter((r) => r.url === CIVICI)
    expect(after.map((r) => civiciLayout.regionOfRequest(r)).slice(0, 3)).toEqual([
      'footer',
      'page index',
      'page index',
    ])
    expect(pageIndexRequests(fetch)).toHaveLength(4)
  })

  it('abandons a prefetch under way when the collection is reloaded', async () => {
    const files = fileFetch(ROOT)
    // The access points answer only once the gate opens.
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === CIVICI) await gate
      return files(input, init)
    }
    const addresses = await openAddresses({ url: URL_, fetch })
    const unhandled = await unhandledDuring(async () => {
      await addresses.streets(VACONE, 'san giov')
      // The streets file changes: the next read of it reloads the collection.
      files.reportSize('indirizzi-index/2026-11-02/vie.parquet', 1, 1)
      expect(await addresses.streets('001255', 'via')).not.toEqual([])
      expect(files.log.filter((r) => r.url === URL_)).toHaveLength(2)
      await sleep(10)
      release()
      await prefetched(files)
    })
    expect(unhandled).toEqual([])
    // The old prefetch's footer request went out aborted; the new one read the footer and the page index.
    const civici = files.log.filter((r) => r.url === CIVICI)
    expect(civici[0]).toMatchObject({ aborted: true })
    expect(civici.slice(1).map((r) => civiciLayout.regionOfRequest(r))).toEqual([
      'footer',
      'page index',
      'page index',
    ])
  })
})

describe('the ./addresses entry point', () => {
  it('imports no gazetteer or geocoder code', async () => {
    const src = fileURLToPath(new URL('../src/', import.meta.url))
    const seen = new Set<string>()
    const visit = async (file: string) => {
      if (seen.has(file)) return
      seen.add(file)
      const text = await readFile(join(src, `${file}.ts`), 'utf8')
      for (const m of text.matchAll(/from '\.\/([\w-]+)\.js'/g)) await visit(m[1]!)
    }
    await visit('addresses-entry')
    expect(seen.has('addresses')).toBe(true)
    for (const file of seen) expect(file).not.toMatch(/^(gazetteer|geocoder|index)/)
  })

  it('shares its result types with the gazetteer, so both entries can be re-exported together', async () => {
    // Two declarations of one name make `export *` of both entries ambiguous (TS2308).
    const src = fileURLToPath(new URL('../src/', import.meta.url))
    const declaring: string[] = []
    for (const file of await readdir(src)) {
      if (!file.endsWith('.ts')) continue
      const text = await readFile(join(src, file), 'utf8')
      if (/^export (?:type|interface) (?:Bbox|Rank|MatchClass)\b/m.test(text)) declaring.push(file)
    }
    expect(declaring.sort()).toEqual(['rank.ts', 'types.ts'])
    const types = await readFile(join(src, 'types.ts'), 'utf8')
    expect(types).toMatch(/^export type Bbox\b/m)
    expect(types).not.toMatch(/^import /m)
  })
})
