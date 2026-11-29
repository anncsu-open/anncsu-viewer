import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import * as entry from '../src/index'
import {
  compareRank,
  createGeocoder,
  openAddresses,
  openGazetteer,
  type Address,
  type Addresses,
  type Gazetteer,
  type Place,
  type Rank,
  type Suggestion,
} from '../src/index'
import { foldName, foldQueryName } from '../src/normalize'
import { matchClass } from '../src/rank'
import { fileFetch, type FileFetch } from './helpers/fileFetch'

const ROOT = fileURLToPath(new URL('./fixtures/data/', import.meta.url))
const ORIGIN = 'http://fixtures.test/'
const GAZETTEER = `${ORIGIN}gazetteer/collection.json`
const ADDRESSES = `${ORIGIN}indirizzi-index/collection.json`
const CIVICI = `${ORIGIN}indirizzi-index/2026-11-02/civici.parquet`

const VACONE = '057072'
const CASTRO_BG = '016065'
const CASTRO_LE = '075096'
const ROCCABIANCA = '034030'

/**
 * A geocoder over the fixture index. `asked` lists the comuni whose
 * addresses it searched, in order. `gazetteer` replaces the fixture's.
 */
async function open(
  options: {
    fetch?: typeof globalThis.fetch
    places?: Record<string, Place[]>
    gazetteer?: Gazetteer
  } = {},
) {
  const files = fileFetch(ROOT)
  const fetch = options.fetch ?? files
  const [gazetteer, addresses] = await Promise.all([
    openGazetteer({ url: GAZETTEER, fetch }),
    openAddresses({ url: ADDRESSES, fetch }),
  ])
  const comuni =
    options.gazetteer ?? (options.places ? withPlaces(gazetteer, options.places) : gazetteer)
  const asked: string[] = []
  const recorded: Addresses = {
    ...addresses,
    suggest: (code, text, searchOptions) => {
      asked.push(code)
      return addresses.suggest(code, text, searchOptions)
    },
  }
  return { files, asked, geocoder: createGeocoder({ gazetteer: comuni, addresses: recorded }) }
}

/**
 * A gazetteer of the comuni given, for names the fixture lacks. It classes
 * names as the real one does, typos left out.
 */
function listGazetteer(comuni: [featureId: string, name: string, parentName: string][]): Gazetteer {
  const all = comuni.map(([id, name, parent]) => place(id, name, parent, { matchClass: 'exact' }))
  const key = (p: Place) => ({ rank: p.rank, name: p.name, id: p.featureId })
  return {
    async search(text, { limit = 10 } = {}) {
      const query = foldQueryName(text)
      return all
        .flatMap((p): Place[] => {
          const found = matchClass(foldName(p.name), query)
          return found ? [{ ...p, bbox: [...p.bbox], rank: { matchClass: found } }] : []
        })
        .sort((a, b) => compareRank(key(a), key(b)))
        .slice(0, limit)
    },
    async get(featureId) {
      return all.find((p) => p.featureId === featureId)
    },
  }
}

/**
 * The fixture gazetteer, answering some texts with the places given instead:
 * the fixture has no two comuni whose names a typo can confuse.
 */
function withPlaces(gazetteer: Gazetteer, places: Record<string, Place[]>): Gazetteer {
  return {
    async search(text, options) {
      const given = places[text.trim().toLowerCase()]
      if (!given) return gazetteer.search(text, options)
      return given.map((p) => ({ ...p, bbox: [...p.bbox], rank: { ...p.rank } }))
    },
    get: (featureId, options) => gazetteer.get(featureId, options),
  }
}

function place(featureId: string, name: string, parentName: string, rank: Rank): Place {
  return {
    type: 'place',
    featureId,
    name,
    label: name,
    parentName,
    bbox: [12, 42, 13, 43],
    score: 0,
    rank,
  }
}

/** Requests to the address index's files, its collection left out. */
const addressRequests = (files: FileFetch) =>
  files.log.filter((r) => r.url.includes('/indirizzi-index/2026-11-02/'))

const labels = (found: Suggestion[]) => found.map((r) => r.label)

describe('the "." entry point', () => {
  it('exports the geocoder and both searches, and no internal module', () => {
    expect(Object.keys(entry).sort()).toEqual([
      'AddressSearchControl',
      'FULL_LOAD_BYTES',
      'compareRank',
      'createGeocoder',
      'declaresExtension',
      'openAddresses',
      'openFromCollection',
      'openGazetteer',
    ])
  })
})

describe('a comune alone', () => {
  it('finds Roma as a place, without reading the address index', async () => {
    const { files, geocoder } = await open()
    const found = await geocoder.suggest('Roma')
    expect(found).toEqual([
      expect.objectContaining({ type: 'place', featureId: '058091', label: 'Roma' }),
    ])
    expect(addressRequests(files)).toEqual([])
  })

  it('finds the comune while the text after a comma is still empty', async () => {
    const { geocoder } = await open()
    const found = await geocoder.suggest('Vacone, ')
    expect(found).toEqual([expect.objectContaining({ type: 'place', featureId: VACONE })])
  })

  it('gives the comune when nothing in it matches the rest of the text', async () => {
    const { geocoder } = await open()
    const found = await geocoder.suggest('Vacone, via xyzzy')
    expect(found).toEqual([
      expect.objectContaining({ type: 'place', featureId: VACONE, label: 'Vacone' }),
    ])
  })
})

describe('a comune and an address', () => {
  it.each([
    'Vacone, Via San Giovanni 1',
    'Vacone Via San Giovanni 1',
    'Via San Giovanni 1, Vacone',
    'Via San Giovanni 1 Vacone',
  ])('finds number 1 on VIA SAN GIOVANNI in Vacone from "%s"', async (text) => {
    const { geocoder } = await open()
    const found = await geocoder.suggest(text)
    expect(found[0]).toEqual(
      expect.objectContaining({
        type: 'address',
        codiceIstat: VACONE,
        comune: 'Vacone',
        streetId: 468312,
        street: 'VIA SAN GIOVANNI',
        number: 1,
        label: 'VIA SAN GIOVANNI 1, Vacone',
        rank: { matchClass: 'exact' },
        comuneMatch: { matchClass: 'exact' },
      }),
    )
    expect(labels(found).slice(1, 3)).toEqual([
      'VIA SAN GIOVANNI 10, Vacone',
      'VIA SAN GIOVANNI 11, Vacone',
    ])
  })

  it.each(['Castro, Via Garibaldi', 'Castro Via Garibaldi'])(
    'gives one entry for each Castro with the street, told apart by province: "%s"',
    async (text) => {
      const { geocoder } = await open()
      const found = await geocoder.suggest(text)
      // Equal matches: the comune with more addresses, Castro (Lecce), first.
      expect(found).toEqual([
        expect.objectContaining({
          type: 'street',
          codiceIstat: CASTRO_LE,
          streetId: 1025734,
          name: 'VIA GIUSEPPE GARIBALDI',
          label: 'VIA GIUSEPPE GARIBALDI, Castro (Lecce)',
          comuneMatch: { matchClass: 'exact' },
        }),
        expect.objectContaining({
          type: 'street',
          codiceIstat: CASTRO_BG,
          streetId: 124845,
          name: 'VIA GIUSEPPE GARIBALDI',
          label: 'VIA GIUSEPPE GARIBALDI, Castro (Bergamo)',
          comuneMatch: { matchClass: 'exact' },
        }),
      ])
    },
  )

  it('adds the province when only one of two same-name comuni has the street', async () => {
    const { geocoder } = await open()
    const found = await geocoder.suggest('Castro v.le Roma')
    expect(found).toEqual([
      expect.objectContaining({
        type: 'street',
        codiceIstat: CASTRO_BG,
        label: 'VIALE ROMA, Castro (Bergamo)',
      }),
    ])
  })

  it('places a better match in one comune before a weaker one in the other', async () => {
    const { geocoder } = await open()
    const found = await geocoder.suggest('Castro, via roma')
    expect(labels(found)).toEqual([
      'VIA ROMA, Castro (Lecce)',
      'VIA ROMANELLI, Castro (Lecce)',
      'VIALE ROMA, Castro (Bergamo)',
    ])
  })

  it('takes turns between same-name comuni on equal matches, so the limit keeps both', async () => {
    const { geocoder } = await open()
    const found = await geocoder.suggest('Castro, via', { limit: 4 })
    expect(found.map((r) => r.type !== 'place' && r.codiceIstat)).toEqual([
      CASTRO_LE,
      CASTRO_BG,
      CASTRO_LE,
      CASTRO_BG,
    ])
  })

  it('lists the number typed in every comune before the longer numbers', async () => {
    const exact: Rank = { matchClass: 'exact' }
    // Castro (Bergamo) first, as a gazetteer could order them; its street has no 1.
    const { geocoder } = await open({
      places: {
        castro: [
          place(CASTRO_BG, 'Castro', 'Bergamo', exact),
          place(CASTRO_LE, 'Castro', 'Lecce', exact),
        ],
      },
    })
    const found = (await geocoder.suggest('Castro, via garibaldi 1', { limit: 30 })) as Address[]
    expect(found[0]).toMatchObject({
      label: 'VIA GIUSEPPE GARIBALDI 1, Castro (Lecce)',
      number: 1,
      rank: { matchClass: 'wordPrefix' },
    })
    // The number typed, then the longer numbers of both comuni, then the offered ones.
    const order = found.map((a) => (a.alternative ? 2 : a.number === 1 ? 0 : 1))
    expect(order).toEqual([...order].sort())
    expect(new Set(order)).toEqual(new Set([0, 1, 2]))
    expect(new Set(found.map((a) => a.codiceIstat))).toEqual(new Set([CASTRO_BG, CASTRO_LE]))
  })

  it('searches at most three comuni of one name', async () => {
    const exact: Rank = { matchClass: 'exact' }
    const { geocoder } = await open({
      places: {
        castro: [
          place(CASTRO_BG, 'Castro', 'Bergamo', exact),
          place(CASTRO_LE, 'Castro', 'Lecce', exact),
          place(VACONE, 'Castro', 'Rieti', exact),
          place(ROCCABIANCA, 'Castro', 'Parma', exact),
        ],
      },
    })
    const found = await geocoder.suggest('Castro, via', { limit: 500 })
    const codes = new Set(found.map((r) => r.type !== 'place' && r.codiceIstat))
    expect([...codes].sort()).toEqual([CASTRO_BG, VACONE, CASTRO_LE])
    expect(found.find((r) => r.type !== 'place' && r.codiceIstat === VACONE)?.label).toMatch(
      /, Castro \(Rieti\)$/,
    )
  })

  it('takes the start of a name before a comma, and only a whole name before a street type', async () => {
    const { geocoder } = await open()
    const comma = await geocoder.suggest('Vac, Via San Giovanni 1')
    expect(comma[0]).toEqual(
      expect.objectContaining({
        label: 'VIA SAN GIOVANNI 1, Vacone',
        comuneMatch: { matchClass: 'prefix' },
      }),
    )
    const spaced = await geocoder.suggest('Vac Via San Giovanni 1')
    expect(spaced.filter((r) => r.type !== 'place')).toEqual([])
  })

  it('takes a street type with a typo as the start of the address', async () => {
    const { geocoder } = await open()
    const found = await geocoder.suggest('Vacone vai san giovanni 1')
    expect(found[0]).toEqual(
      expect.objectContaining({
        label: 'VIA SAN GIOVANNI 1, Vacone',
        rank: expect.objectContaining({ matchClass: 'fuzzy' }),
        comuneMatch: { matchClass: 'exact' },
      }),
    )
  })

  it('adds the province when a comune of the same name matched but was not searched', async () => {
    const prefix: Rank = { matchClass: 'prefix' }
    const { geocoder } = await open({
      places: {
        cas: [
          place(VACONE, 'Casa', 'Rieti', prefix),
          place(CASTRO_BG, 'Castro', 'Bergamo', prefix),
          place(ROCCABIANCA, 'Castello', 'Parma', prefix),
          place(CASTRO_LE, 'Castro', 'Lecce', prefix),
        ],
      },
    })
    const found = await geocoder.suggest('Cas, via giuseppe garibaldi')
    expect(labels(found)).toEqual(['VIA GIUSEPPE GARIBALDI, Castro (Bergamo)'])
  })

  it('reads a text with more than one comma', async () => {
    const { geocoder } = await open()
    const found = await geocoder.suggest('Via San Giovanni, 1, Vacone')
    expect(found[0]?.label).toBe('VIA SAN GIOVANNI 1, Vacone')
  })

  it('reads a comune before a street type when no side of a comma names one', async () => {
    const { geocoder } = await open()
    const found = await geocoder.suggest('Vacone Via San Giovanni, 1')
    expect(found[0]?.label).toBe('VIA SAN GIOVANNI 1, Vacone')
  })

  it('keeps only the side of the comma that names a comune best', async () => {
    // "Sa" starts Savona and Sant'Ambrogio di Torino, where "Roma" finds a
    // street, but "Roma" is a comune's whole name: the text is read as a street of Roma.
    const { geocoder } = await open()
    const found = await geocoder.suggest('Roma, Sa')
    expect(found).toEqual([expect.objectContaining({ type: 'place', featureId: '058091' })])
  })

  it('lists a result once when both sides name the same comune', async () => {
    const { geocoder } = await open()
    const found = await geocoder.suggest('Vacone, Vacone')
    expect(labels(found)).toEqual(['PIAZZALE VACONIO, Vacone'])
  })

  it('offers a comune whose name only contains the text, without searching it', async () => {
    const { files, geocoder } = await open()
    const found = await geocoder.suggest('Ambrogio, via fratelli cervi')
    expect(found).toEqual([
      expect.objectContaining({
        type: 'place',
        featureId: '001255',
        rank: { matchClass: 'wordPrefix' },
      }),
    ])
    expect(addressRequests(files)).toEqual([])
  })

  it('loads the gazetteer once when it searches both sides of a comma', async () => {
    const comuniRequests = (files: FileFetch) =>
      files.log.filter((r) => r.url.endsWith('/comuni.parquet')).length
    const alone = await open()
    await alone.geocoder.suggest('Vacone')
    const { files, geocoder } = await open()
    await geocoder.suggest('Vacone, Via San Giovanni 1')
    expect(comuniRequests(files)).toBe(comuniRequests(alone.files))
  })

  it('reads a comune of several words up to the street type', async () => {
    const { geocoder } = await open()
    const found = await geocoder.suggest('Sant’Ambrogio di Torino via fratelli cervi 10/1')
    expect(found[0]).toEqual(
      expect.objectContaining({
        type: 'address',
        codiceIstat: '001255',
        label: "VIA FRATELLI CERVI 10/1, Sant'Ambrogio di Torino",
      }),
    )
  })

  it('takes the longest run of words that names a comune', async () => {
    // "Vacone" is a comune and BORGO a street type, so a shorter run would
    // also fit; the longer name must win.
    const { geocoder } = await open({
      places: {
        'vacone borgo': [place(VACONE, 'Vacone Borgo', 'Rieti', { matchClass: 'exact' })],
      },
    })
    const found = await geocoder.suggest('Vacone Borgo Via San Giovanni 1')
    expect(found[0]?.label).toBe('VIA SAN GIOVANNI 1, Vacone Borgo')
  })
})

describe('parts of the text that are not a comune', () => {
  // Comuni that start with "v" and "via" in the national gazetteer; their
  // codes are not in the fixture address index.
  const places = {
    v: [
      place('001304', 'Viù', 'Torino', { matchClass: 'prefix' }),
      place('001290', 'Vaie', 'Torino', { matchClass: 'prefix' }),
      place('081024', 'Vita', 'Trapani', { matchClass: 'prefix' }),
    ],
    via: [
      place('013237', 'Viale', 'Asti', { matchClass: 'prefix' }),
      place('035044', 'Viano', 'Reggio Emilia', { matchClass: 'prefix' }),
      place('005116', 'Viarigi', 'Asti', { matchClass: 'prefix' }),
    ],
  }

  it.each(['Vcaone, v', 'Vcaone, via'])(
    'keeps the corrected comune when the street side is short or a street type: "%s"',
    async (text) => {
      const { asked, geocoder } = await open({ places })
      const found = await geocoder.suggest(text)
      expect(asked).toEqual([VACONE])
      expect(found[0]).toEqual(
        expect.objectContaining({
          type: 'street',
          codiceIstat: VACONE,
          comuneMatch: expect.objectContaining({ matchClass: 'fuzzy' }),
        }),
      )
      expect(
        found.every(
          (r) =>
            (r.type === 'place' ? r.featureId : r.codiceIstat) === VACONE &&
            (r.type === 'place' || r.comuneMatch.matchClass === 'fuzzy'),
        ),
      ).toBe(true)
    },
  )

  it('searches no comune for a street and a single letter', async () => {
    const { asked, geocoder } = await open({ places })
    await geocoder.suggest('Via San Giovanni 1, V')
    expect(asked).toEqual([])
  })

  it('still takes a comune whose whole name starts with a street type', async () => {
    const { asked, geocoder } = await open({
      places: { viale: [place(CASTRO_BG, 'Viale', 'Asti', { matchClass: 'exact' })] },
    })
    const found = await geocoder.suggest('Viale, via roma')
    expect(asked).toEqual([CASTRO_BG])
    expect(found[0]).toEqual(
      expect.objectContaining({ label: 'VIALE ROMA, Viale', comuneMatch: { matchClass: 'exact' } }),
    )
  })

  it('takes two letters as the start of a comune name', async () => {
    const { asked, geocoder } = await open()
    const found = await geocoder.suggest('Sa, via roma')
    // Sant'Ambrogio di Torino and Savona start with "sa"; the first has more addresses.
    expect(asked).toEqual(['001255', '009056'])
    expect(found[0]).toEqual(
      expect.objectContaining({ codiceIstat: '001255', comuneMatch: { matchClass: 'prefix' } }),
    )
  })

  it.each(['Via San Giovanni 1, Vacone,', 'Vacone, Via San Giovanni 1,'])(
    'ignores a trailing comma: "%s"',
    async (text) => {
      const { geocoder } = await open()
      const found = await geocoder.suggest(text)
      expect(found[0]).toEqual(
        expect.objectContaining({ type: 'address', label: 'VIA SAN GIOVANNI 1, Vacone' }),
      )
    },
  )
})

describe('a comune after the address, with no comma', () => {
  it('finds a number in Roma typed with the comune last', async () => {
    const { geocoder } = await open()
    const found = await geocoder.suggest('via dei fori imperiali 25 roma')
    expect(found[0]).toEqual(
      expect.objectContaining({
        type: 'address',
        codiceIstat: '058091',
        label: 'VIA DEI FORI IMPERIALI 25, Roma',
      }),
    )
  })

  it('finds the street when the comune follows its name', async () => {
    const { geocoder } = await open()
    const found = await geocoder.suggest('via san giovanni vacone')
    expect(found[0]).toEqual(
      expect.objectContaining({ type: 'street', codiceIstat: VACONE, streetId: 468312 }),
    )
  })

  it('reads a comune of several words at the end', async () => {
    const { geocoder } = await open()
    const found = await geocoder.suggest('via fratelli cervi 10/1 Sant’Ambrogio di Torino')
    expect(found[0]?.label).toBe("VIA FRATELLI CERVI 10/1, Sant'Ambrogio di Torino")
  })

  it('takes the longest run of words at the end that names a comune', async () => {
    const gazetteer = listGazetteer([
      ['900003', 'Sesto', 'Bolzano/Bozen'],
      ['900004', 'Sesto Calende', 'Varese'],
      ['900007', 'Calende', 'Varese'],
    ])
    const { asked, geocoder } = await open({ gazetteer })
    await geocoder.suggest('Via Roma 1 Sesto Calende')
    expect(asked).toEqual(['900004'])
  })

  it.each(['via vacone', 'Via Roma'])(
    'reads "%s" as a street, not as a street type in a comune',
    async (text) => {
      const { asked, geocoder } = await open()
      await geocoder.suggest(text)
      expect(asked).toEqual([])
    },
  )
})

describe('a comune name with words like a street type', () => {
  const gazetteer = listGazetteer([
    ['900001', 'Laino', 'Como'],
    ['900002', 'Laino Borgo', 'Cosenza'],
    ['900003', 'Sesto', 'Bolzano/Bozen'],
    ['900004', 'Sesto Calende', 'Varese'],
    ['900005', 'Bolzano', 'Bolzano/Bozen'],
    ['900006', 'Bolzano Vicentino', 'Vicenza'],
  ])

  it.each([
    ['Laino Borgo', '900002'],
    ['Laino Bor', '900002'],
    ['Sesto Cale', '900004'],
    ['Bolzano Vi', '900006'],
  ])('keeps "%s" whole, as the name of a comune or its start', async (text, featureId) => {
    const { asked, geocoder } = await open({ gazetteer })
    const found = await geocoder.suggest(text)
    expect(found).toEqual([expect.objectContaining({ type: 'place', featureId })])
    expect(asked).toEqual([])
  })

  it('still reads a comune before a street type that no comune name goes on with', async () => {
    const { asked, geocoder } = await open({ gazetteer })
    await geocoder.suggest('Sesto Via Roma')
    expect(asked).toEqual(['900003'])
    asked.length = 0
    await geocoder.suggest('Laino Borgo Via Roma 1')
    expect(asked).toEqual(['900002'])
  })

  it('reads Roma and a street type alone as the streets of Roma', async () => {
    const { geocoder } = await open()
    const found = await geocoder.suggest('Roma Via')
    expect(found[0]).toEqual(expect.objectContaining({ type: 'street', codiceIstat: '058091' }))
    expect(found[0]?.label).toMatch(/^VIA .*, Roma$/)
  })
})

describe('abbreviated street types', () => {
  it.each([
    ['Vacone, p.zza San Giovanni', 'PIAZZA SAN GIOVANNI, Vacone'],
    ['Vacone p.zza San Giovanni', 'PIAZZA SAN GIOVANNI, Vacone'],
    ['Vacone, v. san giovanni 1', 'VIA SAN GIOVANNI 1, Vacone'],
    ['Vacone v. san giovanni 1', 'VIA SAN GIOVANNI 1, Vacone'],
  ])('expands "%s"', async (text, label) => {
    const { geocoder } = await open()
    const found = await geocoder.suggest(text)
    expect(found[0]?.label).toBe(label)
  })
})

describe('a comune name with a typo', () => {
  it('finds the Vacone address, with the comune match marked fuzzy', async () => {
    const { geocoder } = await open()
    const found = await geocoder.suggest('Vcaone, via san giovanni 1')
    expect(found[0]).toEqual(
      expect.objectContaining({
        type: 'address',
        codiceIstat: VACONE,
        streetId: 468312,
        number: 1,
        label: 'VIA SAN GIOVANNI 1, Vacone',
        rank: { matchClass: 'exact' },
        comuneMatch: { matchClass: 'fuzzy', similarity: expect.closeTo(0.95, 5) },
      }),
    )
    expect(found.every((r) => r.type !== 'place' && r.comuneMatch.matchClass === 'fuzzy')).toBe(
      true,
    )
  })

  it('takes the only comune close to the text, even below 0.94', async () => {
    const { geocoder } = await open()
    // Jaro-Winkler of "vacona" and "vacone" is 0.933.
    const found = await geocoder.suggest('Vacona, via san giovanni 1')
    expect(found[0]).toEqual(
      expect.objectContaining({
        label: 'VIA SAN GIOVANNI 1, Vacone',
        comuneMatch: { matchClass: 'fuzzy', similarity: expect.closeTo(0.9333, 3) },
      }),
    )
  })

  it('takes both comuni of one name, told apart by province', async () => {
    const { geocoder } = await open()
    const found = await geocoder.suggest('Catsro, Via Garibaldi')
    expect(found).toEqual([
      expect.objectContaining({
        label: 'VIA GIUSEPPE GARIBALDI, Castro (Lecce)',
        comuneMatch: { matchClass: 'fuzzy', similarity: expect.any(Number) },
      }),
      expect.objectContaining({
        label: 'VIA GIUSEPPE GARIBALDI, Castro (Bergamo)',
        comuneMatch: { matchClass: 'fuzzy', similarity: expect.any(Number) },
      }),
    ])
  })

  it('offers the comuni to choose from when none is clearly meant', async () => {
    const { files, geocoder } = await open({
      places: {
        vcone: [
          place(VACONE, 'Vacone', 'Rieti', { matchClass: 'fuzzy', similarity: 0.93 }),
          place('069099', 'Vacri', 'Chieti', { matchClass: 'fuzzy', similarity: 0.91 }),
        ],
      },
    })
    const found = await geocoder.suggest('Vcone, via san giovanni 1')
    expect(found).toEqual([
      expect.objectContaining({ type: 'place', featureId: VACONE }),
      expect.objectContaining({ type: 'place', featureId: '069099' }),
    ])
    expect(addressRequests(files)).toEqual([])
  })

  it('takes the best of several comuni from a similarity of 0.94', async () => {
    const { geocoder } = await open({
      places: {
        vcone: [
          place(VACONE, 'Vacone', 'Rieti', { matchClass: 'fuzzy', similarity: 0.94 }),
          place('069099', 'Vacri', 'Chieti', { matchClass: 'fuzzy', similarity: 0.93 }),
        ],
      },
    })
    const found = await geocoder.suggest('Vcone, via san giovanni 1')
    expect(found[0]).toEqual(
      expect.objectContaining({
        label: 'VIA SAN GIOVANNI 1, Vacone',
        comuneMatch: { matchClass: 'fuzzy', similarity: 0.94 },
      }),
    )
    expect(found.some((r) => r.type !== 'place' && r.codiceIstat === '069099')).toBe(false)
  })
})

describe('aborting (Review Focus 1)', () => {
  it('rejects an aborted call at once with its AbortError, and only the newer call answers', async () => {
    const files = fileFetch(ROOT)
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    let reached!: () => void
    const held = new Promise<void>((resolve) => (reached = resolve))
    let holding = true
    // The first request for the access points waits until it is released,
    // then answers although its call was aborted, as a response already on
    // its way would.
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (holding && String(input) === CIVICI) {
        holding = false
        reached()
        await gate
        return files(input, { ...init, signal: undefined })
      }
      return files(input, init)
    }) as typeof globalThis.fetch
    const { geocoder } = await open({ fetch })

    const older = new AbortController()
    const first = geocoder.suggest('Vacone, Via San Giovanni 1', { signal: older.signal }).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    )
    await held
    older.abort()
    // The newer call needs the same access points and joins the read held above.
    let answered = false
    const second = geocoder
      .suggest('Vacone, Via San Giovanni 2', { signal: new AbortController().signal })
      .then((found) => ((answered = true), found))

    // The older call rejects while the response is still on its way.
    const outcome = await first
    expect(outcome).not.toHaveProperty('value')
    expect(outcome).toEqual({ error: older.signal.reason })
    expect((outcome as { error: Error }).error.name).toBe('AbortError')
    expect(answered).toBe(false)

    release()
    const found = await second
    expect(found[0]).toEqual(
      expect.objectContaining({ type: 'address', number: 2, label: 'VIA SAN GIOVANNI 2, Vacone' }),
    )
    expect(files.log.filter((r) => r.url === CIVICI)[0]!.aborted).toBeUndefined()
  })

  it('rejects a call aborted while it answers from memory', async () => {
    const { files, geocoder } = await open()
    await geocoder.suggest('Vacone, Via San Giovanni 1')
    const requests = files.requests
    const controller = new AbortController()
    const again = geocoder.suggest('Vacone, Via San Giovanni 1', { signal: controller.signal })
    controller.abort()
    await expect(again).rejects.toBe(controller.signal.reason)
    expect(files.requests).toBe(requests)
  })

  it('rejects an aborted call even when the searches it uses ignore the signal', async () => {
    const fetch = fileFetch(ROOT)
    const gazetteer = await openGazetteer({ url: GAZETTEER, fetch })
    const addresses = await openAddresses({ url: ADDRESSES, fetch })
    const geocoder = createGeocoder({
      gazetteer: {
        search: (text, options) => gazetteer.search(text, { ...options, signal: undefined }),
        get: gazetteer.get,
      },
      addresses: {
        ...addresses,
        suggest: (code, text, options) =>
          addresses.suggest(code, text, { ...options, signal: undefined }),
      },
    })
    const aborted = AbortSignal.abort()
    const requests = fetch.requests
    await expect(geocoder.suggest('Vacone, Via San Giovanni 1', { signal: aborted })).rejects.toBe(
      aborted.reason,
    )
    expect(fetch.requests).toBe(requests)
    for (const text of ['Roma', 'Vacone, Via San Giovanni 1']) {
      const controller = new AbortController()
      const found = geocoder.suggest(text, { signal: controller.signal })
      controller.abort()
      await expect(found).rejects.toBe(controller.signal.reason)
    }
  })

  it('rejects at once when the signal is already aborted', async () => {
    const { files, geocoder } = await open()
    const requests = files.requests
    const controller = new AbortController()
    controller.abort()
    await expect(geocoder.suggest('Roma', { signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(files.requests).toBe(requests)
  })
})

describe('typing quickly (shared reads)', () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  /** The requests that asked for the same bytes of the same file more than once. */
  function repeated(files: FileFetch): string[] {
    const seen = new Map<string, number>()
    for (const r of files.log) {
      const key = `${r.url} ${r.range}`
      seen.set(key, (seen.get(key) ?? 0) + 1)
    }
    return [...seen].filter(([, n]) => n > 1).map(([key, n]) => `${key} x${n}`)
  }

  it('fills the cache while each keystroke aborts the previous one', async () => {
    const { files, geocoder } = await open()
    files.delay = 15
    const text = 'Vacone, via san giovanni 1'
    const calls: Promise<Suggestion[]>[] = []
    const controllers: AbortController[] = []
    for (let i = 1; i <= text.length; i++) {
      controllers.at(-1)?.abort()
      controllers.push(new AbortController())
      const call = geocoder.suggest(text.slice(0, i), { signal: controllers.at(-1)!.signal })
      // Seen as handled now; allSettled reads the outcome below.
      call.catch(() => {})
      calls.push(call)
      await sleep(5)
    }
    const results = await Promise.allSettled(calls)
    // A keystroke answered before the next one, or rejected with its own AbortError.
    results.slice(0, -1).forEach((result, i) => {
      if (result.status === 'rejected') expect(result.reason).toBe(controllers[i]!.signal.reason)
    })
    // Once the data of a step is in memory, the keystrokes after it answer while typing.
    expect(results.filter((r) => r.status === 'fulfilled').length).toBeGreaterThan(1)
    const last = results.at(-1) as PromiseFulfilledResult<Suggestion[]>
    expect(last.value[0]?.label).toBe('VIA SAN GIOVANNI 1, Vacone')
    // Every footer and row group was asked for once, whatever keystroke asked first.
    expect(repeated(files)).toEqual([])
  })

  it('reads each footer once when the text names two comuni of one name', async () => {
    const { files, geocoder } = await open()
    files.delay = 5
    const found = await geocoder.suggest('Castro, via garibaldi 1')
    expect(new Set(found.map((r) => r.type !== 'place' && r.codiceIstat))).toEqual(
      new Set([CASTRO_BG, CASTRO_LE]),
    )
    const footer = (url: string) => files.log.filter((r) => r.url === url)[0]!.range
    for (const url of [`${ORIGIN}indirizzi-index/2026-11-02/vie.parquet`, CIVICI]) {
      expect(files.log.filter((r) => r.url === url && r.range === footer(url))).toHaveLength(1)
    }
    expect(repeated(files)).toEqual([])
  })
})

describe('failures', () => {
  it('passes on the error when the address files are gone', async () => {
    const files = fileFetch(ROOT)
    files.respond('indirizzi-index/2026-11-02/civici.parquet', 404)
    const { geocoder } = await open({ fetch: files })
    await expect(geocoder.suggest('Vacone, Via San Giovanni 1')).rejects.toMatchObject({
      name: 'StaleIndexError',
      status: 404,
    })
  })
})

describe('limits', () => {
  it('keeps to the limit, and gives nothing for a limit of 0 or text with no letters', async () => {
    const { geocoder } = await open()
    expect(await geocoder.suggest('Vacone, via', { limit: 2 })).toHaveLength(2)
    expect(await geocoder.suggest('Vacone, via', { limit: 0 })).toEqual([])
    expect(await geocoder.suggest(' , ')).toEqual([])
  })
})
