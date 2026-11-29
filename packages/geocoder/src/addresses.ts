// Searches the streets and house numbers of one comune in an address index
// built to the address-index contract: a streets file sorted by comune and
// name, and an access-points file sorted by comune and street. A search reads
// the streets row groups of one comune, and the access points of at most
// three streets of the best match class, page by page through the page index,
// and keeps both in memory. The next keystroke for the same street, or for the
// street list, makes no request; a street not read before costs one round of
// page reads. Once a comune's streets are in, the page index of its access
// points is fetched in the background, so that choosing a street costs only
// its data pages.

import { parquetSchema } from 'hyparquet'
import { matchStreetType, matchWords } from './fuzzy.js'
import { foldQueryStreet } from './normalize.js'
import { openIndex, type ParquetAsset, type ParquetRow, type StatisticValue } from './parquet.js'
import { expandAbbreviations, parseNumber, type ParsedNumber } from './query.js'
import { compareRank, MATCH_CLASSES, scoreOf, type MatchClass, type Rank } from './rank.js'
import type { Bbox } from './types.js'

export type { Bbox }

/** A street of a comune. */
export interface Street {
  type: 'street'
  codiceIstat: string
  /** The comune's name, when the index gives it. */
  comune: string | null
  /** ANNCSU `PROGRESSIVO_NAZIONALE`. */
  streetId: number
  /** The name of the street's row that matched best, in another language when that one did. */
  name: string
  /** The name, with the range of numbers when another street found has the same name. */
  label: string
  /** How many access points the street has. */
  numbers: number
  numberMin: number | null
  numberMax: number | null
  bbox: Bbox
  /** Higher is better. */
  score: number
  rank: Rank
}

/** An access point: a house number, or a kilometre mark, on a street. */
export interface Address {
  type: 'address'
  codiceIstat: string
  comune: string | null
  streetId: number
  /** The street's name, as in the matching Street. */
  street: string
  /** ANNCSU `PROGRESSIVO_ACCESSO`. */
  id: number
  number: number | null
  /** ANNCSU `ESPONENTE`: A, B, BIS, 1... */
  suffix: string | null
  /** ANNCSU `SPECIFICITA` as the source gives it: R and ROSSO both mean a red number. */
  specificita: string | null
  /** ANNCSU `METRICO`, the kilometre mark of an access point with no number. */
  metrico: string | null
  /** ANNCSU places the point outside its comune. */
  outOfBounds: boolean
  /** `[lon, lat]`. */
  point: [number, number]
  /**
   * The street name and "12", "12/A", "10 rosso" or "km 8346", with the
   * street's range of numbers when another street found has the same name.
   */
  label: string
  score: number
  rank: Rank
  /** Set on a number offered because the street lacks the one typed. */
  alternative?: true
}

export interface AddressSearchOptions {
  /** At most this many results; 10 when omitted. */
  limit?: number
  signal?: AbortSignal
}

/** What `lookup` matches. It needs `streetId`, `street` or both. */
export interface LookupQuery {
  codiceIstat: string
  streetId?: number
  /** A street name, matched whole after folding; several streets can share it. */
  street?: string
  number?: number
  suffix?: string
  /** R and ROSSO both match a red number. */
  specificita?: string
}

export interface Addresses {
  /** Streets of the comune whose name matches `text`, best first. */
  streets(codiceIstat: string, text: string, options?: AddressSearchOptions): Promise<Street[]>
  /**
   * Streets when `text` has no house number or kilometre mark. Otherwise the
   * access points of the best matching streets, in the order to show them,
   * with the streets the whole text names placed among them by rank, since
   * a name can end in a number (STRADA STATALE 313).
   */
  suggest(
    codiceIstat: string,
    text: string,
    options?: AddressSearchOptions,
  ): Promise<(Street | Address)[]>
  /** Every access point matching the query, in file order. */
  lookup(query: LookupQuery, options?: { signal?: AbortSignal }): Promise<Address[]>
  /** The codici ISTAT the index holds, sorted. */
  comuni(options?: { signal?: AbortSignal }): Promise<string[]>
}

export interface AddressesOptions {
  /** The URL of the address index's STAC Collection. */
  url: string
  fetch?: typeof globalThis.fetch
  signal?: AbortSignal
}

const STREETS_ROLE = 'address-streets'
const POINTS_ROLE = 'address-points'
const STREET_COLUMNS = {
  required: ['codice_istat', 'street_id', 'name', 'name_norm', 'numbers', 'bbox'],
  optional: ['comune', 'alt_of', 'number_min', 'number_max'],
}
const POINT_COLUMNS = {
  required: ['codice_istat', 'street_id', 'id', 'lon', 'lat'],
  optional: ['number', 'suffix', 'specificita', 'metrico', 'out_of_bounds'],
}
/** The streets whose numbers a suggestion reads, so a vague text costs few requests. */
const NUMBER_STREETS = 3
/** The numbers offered per street when it lacks the one typed. */
const ALTERNATIVES = 2
const RED = new Set(['R', 'ROSSO'])
const EXACT: Rank = { matchClass: 'exact' }

/** A row of the streets file in the form the search uses. */
interface StreetRow {
  codiceIstat: string
  comune: string | null
  /** The street: alt_of on an other-language row, street_id otherwise. */
  streetId: number
  name: string
  nameNorm: string
  words: string[]
  alternate: boolean
  numbers: number
  numberMin: number | null
  numberMax: number | null
  bbox: Bbox
}

/** The street rows of one comune. */
interface StreetTable {
  rows: StreetRow[]
  /** The primary row of each street. */
  primaries: Map<number, StreetRow>
  /** The primary rows of each primary name_norm, by street id. */
  byName: Map<string, StreetRow[]>
}

interface AccessPoint {
  id: number
  number: number | null
  suffix: string | null
  specificita: string | null
  metrico: string | null
  outOfBounds: boolean
  point: [number, number]
}

/** A street found, under its best row; `count`, `name` and `id` are what compareRank reads. */
interface Match {
  row: StreetRow
  rank: Rank
  /** The street's access points: more ranks first among equal matches. */
  count: number
  name: string
  id: number
}

/** An access point to show, before it becomes an Address. */
interface Entry {
  match: Match
  point: AccessPoint
  rank: Rank
  alternative: boolean
}

/** A street query, folded and split once per search. */
export interface StreetQuery {
  /** The folded text. */
  text: string
  words: string[]
  /** The letters of the words: a typo's similarity is 1 - errors / letters. */
  letters: number
  /** The street type one error away from the first word, when that word is not one. */
  streetType: string | null
}

/** Folds a street query as the index folds names, with abbreviated street types expanded. */
export function streetQuery(text: string): StreetQuery {
  const folded = foldQueryStreet(expandAbbreviations(text))
  const words = splitWords(folded)
  const first = words[0]
  const type = first === undefined ? null : matchStreetType(first)
  return {
    text: folded,
    words,
    letters: words.join('').length,
    streetType: type === first ? null : type,
  }
}

/**
 * How a street name matches the query, typos aside: the whole name, its
 * start, each query word the start of a later name word in order ("san giov",
 * "via giov"), or any part.
 */
export function classifyStreet(
  query: StreetQuery,
  nameNorm: string,
  words: string[] = splitWords(nameNorm),
): Exclude<MatchClass, 'fuzzy'> | undefined {
  if (!query.text) return undefined
  if (nameNorm === query.text) return 'exact'
  if (nameNorm.startsWith(query.text)) return 'prefix'
  if (wordsInOrder(query.words, words)) return 'wordPrefix'
  if (nameNorm.includes(query.text)) return 'substring'
  return undefined
}

/**
 * A match with typing errors, word by word, the last word as a prefix. A
 * first word one error from a street type is also tried as that type, at the
 * cost of one error, unless it is a word of the name or the start of one:
 * "valle" in VIA VALLE must not turn into the type "calle".
 */
export function fuzzyStreet(query: StreetQuery, words: string[]): Rank | undefined {
  if (!query.words.length) return undefined
  const options = { lastIsPrefix: true }
  let errors = matchWords(query.words, words, options)?.errors
  const [first, ...rest] = query.words
  if (query.streetType && !words.some((word) => word.startsWith(first!))) {
    const typed = matchWords([query.streetType, ...rest], words, options)
    if (typed && (errors === undefined || typed.errors + 1 < errors)) errors = typed.errors + 1
  }
  if (errors === undefined) return undefined
  return { matchClass: 'fuzzy', similarity: 1 - errors / query.letters }
}

/** Opens the address index of a STAC Collection. Its files are read on the first search. */
export async function openAddresses({ url, fetch, signal }: AddressesOptions): Promise<Addresses> {
  const index = await openIndex(url, fetch, { signal })
  for (const role of [STREETS_ROLE, POINTS_ROLE]) {
    if (!index.collection.assets(role).length) {
      throw new Error(`${url} has no asset with role ${role}`)
    }
  }
  // Per opened asset, so a reloaded collection starts afresh.
  const tables = new WeakMap<ParquetAsset, Map<string, StreetTable>>()
  const points = new WeakMap<ParquetAsset, Map<string, AccessPoint[]>>()
  const codes = new WeakMap<ParquetAsset, string[]>()

  const comuneStreets = async (code: string, signal: AbortSignal | undefined) => {
    const file = await index.open(STREETS_ROLE, { signal })
    const byCode = cacheOf(tables, file)
    let table = byCode.get(code)
    if (!table) {
      const groups = file.groupsWhere('codice_istat', holds(code))
      const columns = columnsOf(file, STREET_COLUMNS)
      const rows = await file.readRows(groups, { columns, signal })
      // A concurrent search may have built the table while this one waited.
      table = byCode.get(code)
      if (!table) {
        table = toStreetTable(rows.filter((row) => row.codice_istat === code))
        byCode.set(code, table)
        prefetchPoints(code)
      }
    }
    return table
  }

  /**
   * Opens the access points and fetches the page index of the comune's row
   * groups, in the background: it starts once the streets are in, so as not
   * to slow them down, and goes on when the search that started it is
   * aborted. A street chosen afterwards costs only its data pages.
   */
  const prefetchPoints = (code: string) =>
    index.prefetch(async (signal) => {
      const file = await index.open(POINTS_ROLE, { signal })
      await file.preparePageIndex(file.groupsWhere('codice_istat', holds(code)), { signal })
    })

  const streetPoints = async (
    code: string,
    streetIds: readonly number[],
    signal: AbortSignal | undefined,
  ) => {
    const file = await index.open(POINTS_ROLE, { signal })
    const byStreet = cacheOf(points, file)
    const key = (id: number) => `${code}:${id}`
    // Sorted, so that keystrokes that choose the same streets share one read.
    const missing = [...new Set(streetIds)]
      .filter((id) => !byStreet.has(key(id)))
      .sort((a, b) => a - b)
    if (missing.length) {
      // Joins the prefetch of the page index when it is still under way.
      await file.preparePageIndex(file.groupsWhere('codice_istat', holds(code)), { signal })
      // The statistics of each column are separate, so a row group or page
      // that ends one comune and starts the next can pass both tests without
      // holding a street. It costs a page per column, and the filter drops
      // its rows.
      const asId = idValue(file)
      const rows = await file.readWhere(
        { codice_istat: { $eq: code }, street_id: { $in: missing.map((id) => asId(id)) } },
        { columns: columnsOf(file, POINT_COLUMNS), signal },
      )
      const found = new Map(missing.map((id) => [id, [] as AccessPoint[]]))
      for (const row of rows) found.get(Number(row.street_id))?.push(toAccessPoint(row))
      for (const [id, list] of found) byStreet.set(key(id), list)
    }
    return new Map(streetIds.map((id) => [id, byStreet.get(key(id))!]))
  }

  const searchStreets = async (
    code: string,
    query: StreetQuery,
    limit: number,
    signal: AbortSignal | undefined,
  ): Promise<Street[]> => {
    if (!query.text || !(limit > 0)) return []
    return index.run(async () => streetResults(await comuneStreets(code, signal), query, limit), {
      signal,
    })
  }

  const searchNumbers = async (
    code: string,
    text: string,
    parsed: ParsedNumber,
    limit: number,
    signal: AbortSignal | undefined,
  ): Promise<(Street | Address)[]> => {
    const query = streetQuery(parsed.street)
    // The number taken off the end can belong to the name, as in STRADA
    // STATALE 313, so the whole text is also searched as a street name.
    const whole = streetQuery(text)
    if (!whole.text || !(limit > 0)) return []
    return index.run(
      async () => {
        const table = await comuneStreets(code, signal)
        // A number with no street text, such as "15", says nothing about the street.
        if (!query.text) return streetResults(table, whole, limit)
        // Only the streets of the best class have their numbers read: the
        // numbers of a weaker street would rank after theirs. So typos are
        // tried only when no street matched otherwise.
        const matches = rankStreets(table, query, 1)
        const best = matches[0]?.rank.matchClass
        const chosen = matches.filter((m) => m.rank.matchClass === best).slice(0, NUMBER_STREETS)
        if (!chosen.length) return streetResults(table, whole, limit)
        const byStreet = await streetPoints(
          code,
          chosen.map((m) => m.id),
          signal,
        )
        const qualified = qualifiers(matches, table)
        const numbered = numberResults(chosen, byStreet, parsed, qualified, limit)
        // A street the whole text names with a typo ranks after every address
        // found otherwise, so typos are tried only if those leave room.
        const room = limit - numbered.filter((a) => a.rank.matchClass !== 'fuzzy').length
        const named = streetResults(table, whole, limit, room)
        return mergeByRank(named, numbered).slice(0, limit)
      },
      { signal },
    )
  }

  return {
    async streets(code, text, { limit = 10, signal } = {}) {
      signal?.throwIfAborted()
      const found = await searchStreets(code, streetQuery(text), limit, signal)
      // Without a request to make, an abort would otherwise go unnoticed.
      signal?.throwIfAborted()
      return found
    },

    async suggest(code, text, { limit = 10, signal } = {}) {
      signal?.throwIfAborted()
      const parsed = parseNumber(expandAbbreviations(text))
      // With no number, the parsed street, which leaves out a "km" still
      // waiting for its digits.
      const found =
        parsed.number === undefined && parsed.metrico === undefined
          ? await searchStreets(code, streetQuery(parsed.street), limit, signal)
          : await searchNumbers(code, text, parsed, limit, signal)
      signal?.throwIfAborted()
      return found
    },

    async lookup(query, { signal } = {}) {
      signal?.throwIfAborted()
      if (query.streetId === undefined && query.street === undefined) {
        throw new TypeError('lookup needs a streetId or a street name')
      }
      const name = query.street === undefined ? undefined : foldQueryStreet(query.street)
      const found = await index.run(
        async () => {
          const table = await comuneStreets(query.codiceIstat, signal)
          // Each street asked, under the row that names it: the one with the
          // name given, or the primary row when only the id is.
          const chosen = new Map<number, StreetRow>()
          for (const row of table.rows) {
            if (query.streetId !== undefined && row.streetId !== Number(query.streetId)) continue
            if (name === undefined ? row.alternate : row.nameNorm !== name) continue
            if (!chosen.has(row.streetId)) chosen.set(row.streetId, row)
          }
          if (!chosen.size) return []
          const matches = [...chosen.values()].map((row) => toMatch(row, EXACT))
          const qualified = qualifiers(matches, table)
          const byStreet = await streetPoints(query.codiceIstat, [...chosen.keys()], signal)
          const out: Address[] = []
          for (const match of matches) {
            for (const point of byStreet.get(match.id)!) {
              if (!fitsLookup(point, query)) continue
              const entry = { match, point, rank: EXACT, alternative: false }
              out.push(toAddress(entry, qualified.get(match.id)))
            }
          }
          return out
        },
        { signal },
      )
      signal?.throwIfAborted()
      return found
    },

    async comuni({ signal } = {}) {
      signal?.throwIfAborted()
      const found = await index.run(
        async () => {
          const file = await index.open(STREETS_ROLE, { signal })
          let known = codes.get(file)
          if (!known) {
            const seen = new Set<string>()
            // A row group whose statistics give a single comune needs no reading;
            // in an index of one comune, none does.
            const mixed = file.groupsWhere('codice_istat', (min, max) => {
              if (min !== max) return true
              seen.add(String(min))
              return false
            })
            const rows = await file.readRows(mixed, { columns: ['codice_istat'], signal })
            for (const row of rows) seen.add(String(row.codice_istat))
            known = codes.get(file) ?? [...seen].sort()
            codes.set(file, known)
          }
          return known
        },
        { signal },
      )
      signal?.throwIfAborted()
      return [...found]
    },
  }
}

function cacheOf<V>(caches: WeakMap<ParquetAsset, Map<string, V>>, file: ParquetAsset) {
  let cache = caches.get(file)
  if (!cache) {
    cache = new Map()
    caches.set(file, cache)
  }
  return cache
}

/** A row-group test for the groups that can hold the comune `code`. */
const holds = (code: string) => (min: StatisticValue, max: StatisticValue) =>
  String(min) <= code && code <= String(max)

/**
 * A street id as the access points hold it, for a filter that compares with
 * strict equality: bigint for int64, as the contract has it, a number otherwise.
 */
function idValue(file: ParquetAsset): (id: number) => bigint | number {
  const column = parquetSchema(file.metadata).children.find((c) => c.element.name === 'street_id')
  return column?.element.type === 'INT64' ? BigInt : Number
}

/** The columns a search reads: those the contract requires, and the optional ones present. */
function columnsOf(file: ParquetAsset, spec: { required: string[]; optional: string[] }) {
  const present = new Set(parquetSchema(file.metadata).children.map((c) => c.element.name))
  const missing = spec.required.filter((c) => !present.has(c))
  if (missing.length) throw new Error(`${file.asset.url} has no column ${missing.join(', ')}`)
  return [...spec.required, ...spec.optional.filter((c) => present.has(c))]
}

/** Words of a folded name or query; a hyphen separates words as a space does. */
function splitWords(folded: string): string[] {
  return folded.split(/[ -]+/).filter(Boolean)
}

/** Whether each query word starts a distinct name word, in order. */
function wordsInOrder(query: readonly string[], name: readonly string[]): boolean {
  if (!query.length) return false
  let at = 0
  for (const word of query) {
    while (at < name.length && !name[at]!.startsWith(word)) at++
    if (at === name.length) return false
    at++
  }
  return true
}

function toStreetTable(rows: readonly Readonly<ParquetRow>[]): StreetTable {
  const streets = rows.map(toStreetRow)
  const primaries = new Map<number, StreetRow>()
  for (const row of streets) {
    if (!row.alternate && !primaries.has(row.streetId)) primaries.set(row.streetId, row)
  }
  const byName = new Map<string, StreetRow[]>()
  for (const row of [...primaries.values()].sort((a, b) => a.streetId - b.streetId)) {
    byName.set(row.nameNorm, [...(byName.get(row.nameNorm) ?? []), row])
  }
  return { rows: streets, primaries, byName }
}

function toStreetRow(row: Readonly<ParquetRow>): StreetRow {
  const bbox = row.bbox as Partial<Record<'xmin' | 'ymin' | 'xmax' | 'ymax', number>> | null
  const altOf = row.alt_of ?? null
  const nameNorm = String(row.name_norm)
  return {
    codiceIstat: String(row.codice_istat),
    comune: stringOrNull(row.comune),
    streetId: Number(altOf ?? row.street_id),
    name: String(row.name),
    nameNorm,
    words: splitWords(nameNorm),
    alternate: altOf !== null,
    numbers: Number(row.numbers),
    numberMin: numberOrNull(row.number_min),
    numberMax: numberOrNull(row.number_max),
    bbox: [Number(bbox?.xmin), Number(bbox?.ymin), Number(bbox?.xmax), Number(bbox?.ymax)],
  }
}

function toAccessPoint(row: Readonly<ParquetRow>): AccessPoint {
  return {
    id: Number(row.id),
    number: numberOrNull(row.number),
    suffix: stringOrNull(row.suffix),
    specificita: stringOrNull(row.specificita),
    metrico: stringOrNull(row.metrico),
    outOfBounds: row.out_of_bounds === true,
    point: [Number(row.lon), Number(row.lat)],
  }
}

const numberOrNull = (value: unknown) =>
  value === null || value === undefined ? null : Number(value)

const stringOrNull = (value: unknown) => (typeof value === 'string' ? value : null)

const toMatch = (row: StreetRow, rank: Rank): Match => ({
  row,
  rank,
  count: row.numbers,
  name: row.name,
  id: row.streetId,
})

/** compareRank, then the primary row before an other-language one. */
const byRank = (a: Match, b: Match) =>
  compareRank(a, b) || Number(a.row.alternate) - Number(b.row.alternate)

/**
 * One match per street, from its best row, best street first. Typos are
 * tried only when the other classes found fewer than `wanted` streets: they
 * rank after those, and comparing every other street costs time on each
 * keystroke in a large comune.
 */
function rankStreets(table: StreetTable, query: StreetQuery, wanted: number): Match[] {
  const best = new Map<number, Match>()
  const keep = (row: StreetRow, rank: Rank) => {
    const match = toMatch(row, rank)
    const held = best.get(row.streetId)
    if (!held || byRank(match, held) < 0) best.set(row.streetId, match)
  }
  for (const row of table.rows) {
    const found = classifyStreet(query, row.nameNorm, row.words)
    if (found) keep(row, { matchClass: found })
  }
  // Typos are tried on the streets that matched no other way, and rank after
  // the others; a street found by name does not also come back as a typo.
  if (best.size < wanted) {
    const matched = new Set(best.keys())
    for (const row of table.rows) {
      if (matched.has(row.streetId)) continue
      const rank = fuzzyStreet(query, row.words)
      if (rank) keep(row, rank)
    }
  }
  return [...best.values()].sort(byRank)
}

/**
 * What sets a street's label apart from another street of the same primary
 * name among `matches`, by street id: " (1–22)". Counted before any limit, so
 * a lone street of such a pair still shows it. Streets with no other of their
 * name among the matches are left out.
 */
function qualifiers(matches: readonly Match[], table: StreetTable): Map<number, string> {
  const primaryOf = (m: Match) => table.primaries.get(m.id) ?? m.row
  const count = new Map<string, number>()
  for (const m of matches) {
    const name = primaryOf(m).nameNorm
    count.set(name, (count.get(name) ?? 0) + 1)
  }
  const out = new Map<number, string>()
  for (const m of matches) {
    const primary = primaryOf(m)
    if (count.get(primary.nameNorm)! < 2) continue
    out.set(m.id, qualifier(primary, table.byName.get(primary.nameNorm) ?? [primary]))
  }
  return out
}

/**
 * The range of numbers when it differs from those of the other streets of the
 * name in the comune; otherwise the street's place among them by street id
 * too, "#2", since a range that is missing or shared tells nothing apart.
 * Both stay the same whatever the query, for one release of the index.
 */
function qualifier(street: StreetRow, sameName: readonly StreetRow[]): string {
  const own = rangeOf(street)
  const others = sameName.filter((other) => other.streetId !== street.streetId)
  if (own && others.every((other) => rangeOf(other) !== own)) return ` (${own})`
  const place = sameName.findIndex((other) => other.streetId === street.streetId)
  const ordinal = place < 0 ? `id ${street.streetId}` : `#${place + 1}`
  return own ? ` (${own}, ${ordinal})` : ` (${ordinal})`
}

/** "1–22", the street's range of numbers, or nothing when it has no numbers. */
function rangeOf(row: StreetRow): string {
  return row.numberMin === null || row.numberMax === null ? '' : `${row.numberMin}–${row.numberMax}`
}

function toStreet(match: Match, qualifier = ''): Street {
  const { row } = match
  return {
    type: 'street',
    codiceIstat: row.codiceIstat,
    comune: row.comune,
    streetId: row.streetId,
    name: row.name,
    label: row.name + qualifier,
    numbers: row.numbers,
    numberMin: row.numberMin,
    numberMax: row.numberMax,
    bbox: [...row.bbox],
    score: scoreOf(match.rank),
    rank: { ...match.rank },
  }
}

/**
 * The streets of a comune matching `query`, best first, labelled. Typos are
 * tried when the other classes found fewer than `wanted` streets.
 */
function streetResults(
  table: StreetTable,
  query: StreetQuery,
  limit: number,
  wanted = limit,
): Street[] {
  const matches = rankStreets(table, query, wanted)
  const qualified = qualifiers(matches, table)
  return matches.slice(0, limit).map((m) => toStreet(m, qualified.get(m.id)))
}

/**
 * The streets the whole text names, placed among the addresses of the number
 * reading by compareRank on their labels: each street goes before the first
 * address it outranks. The addresses keep their own order, and a street comes
 * once, since only the whole-text reading gives streets.
 */
export function mergeByRank(
  streets: readonly Street[],
  addresses: readonly Address[],
): (Street | Address)[] {
  const key = (r: Street | Address) => ({
    rank: r.rank,
    name: r.label,
    id: r.type === 'street' ? r.streetId : r.id,
  })
  const out: (Street | Address)[] = []
  let next = 0
  for (const address of addresses) {
    while (next < streets.length && compareRank(key(streets[next]!), key(address)) < 0) {
      out.push(streets[next++]!)
    }
    out.push(address)
  }
  return out.concat(streets.slice(next))
}

const isRed = (value: string | null | undefined) => !!value && RED.has(value.trim().toUpperCase())

const sameText = (value: string | null, wanted: string) =>
  value !== null && value.trim().toUpperCase() === wanted.trim().toUpperCase()

/** R and ROSSO are both red; other values compare as text. */
const sameSpecificita = (value: string | null, wanted: string) =>
  isRed(wanted) ? isRed(value) : sameText(value, wanted)

/** A suffix worth showing: none for null or blank. */
const suffixOf = (point: AccessPoint) => point.suffix?.trim() || null

/** By number, then plain before suffixed, suffixes in order, black before red, then id. */
function byNumber(a: AccessPoint, b: AccessPoint): number {
  const [sa, sb] = [suffixOf(a) ?? '', suffixOf(b) ?? '']
  return (
    (a.number ?? Infinity) - (b.number ?? Infinity) ||
    Number(sa !== '') - Number(sb !== '') ||
    bySuffix(sa, sb) ||
    Number(isRed(a.specificita)) - Number(isRed(b.specificita)) ||
    a.id - b.id
  )
}

/**
 * Suffixes of digits by value, so 10/2 comes before 10/11, and before any
 * suffix with letters; suffixes with letters as text.
 */
function bySuffix(a: string, b: string): number {
  const [da, db] = [/^\d+$/.test(a), /^\d+$/.test(b)]
  if (da && db) return Number(a) - Number(b) || (a < b ? -1 : a > b ? 1 : 0)
  if (da !== db) return da ? -1 : 1
  return a < b ? -1 : a > b ? 1 : 0
}

/** The worse of a street's rank and the class of its number's match. */
function withNumberClass(rank: Rank, numberClass: MatchClass): Rank {
  return MATCH_CLASSES.indexOf(numberClass) > MATCH_CLASSES.indexOf(rank.matchClass)
    ? { matchClass: numberClass }
    : { ...rank }
}

/**
 * The access points to suggest for a number or kilometre mark on the chosen
 * streets: the number as typed on every street, then the longer numbers that
 * start with it, then, for a street that lacks it, the nearest numbers it has.
 * The numbers of a street found by a typo come after all of those. One entry
 * per street and label, the first.
 */
export function numberResults(
  chosen: readonly Match[],
  byStreet: ReadonlyMap<number, AccessPoint[]>,
  parsed: ParsedNumber,
  qualified: ReadonlyMap<number, string>,
  limit: number,
): Address[] {
  const equal: Entry[] = []
  const longer: Entry[] = []
  const nearest: Entry[] = []
  const entry =
    (match: Match, numberClass: MatchClass, alternative = false) =>
    (point: AccessPoint) => ({
      match,
      point,
      rank: withNumberClass(match.rank, numberClass),
      alternative,
    })
  for (const match of chosen) {
    const points = byStreet.get(match.id)!
    if (parsed.metrico !== undefined) {
      const typed = parsed.metrico
      const marks = points.filter((p) => p.metrico !== null)
      equal.push(...marks.filter((p) => p.metrico === typed).map(entry(match, 'exact')))
      longer.push(
        ...marks
          .filter((p) => p.metrico !== typed && p.metrico!.startsWith(typed))
          .map(entry(match, 'prefix')),
      )
      continue
    }
    const typed = parsed.number!
    const fits = (p: AccessPoint) =>
      (parsed.suffix === undefined || sameText(p.suffix, parsed.suffix)) &&
      (parsed.specificita === undefined || sameSpecificita(p.specificita, parsed.specificita))
    const same = points.filter((p) => p.number === typed && fits(p)).sort(byNumber)
    equal.push(...same.map(entry(match, 'exact')))
    // A suffix or a red mark ends the number, so no longer number can follow.
    if (parsed.suffix === undefined && parsed.specificita === undefined) {
      const digits = String(typed)
      const starting = points.filter(
        (p) => p.number !== null && p.number !== typed && String(p.number).startsWith(digits),
      )
      longer.push(...starting.sort(byNumber).map(entry(match, 'prefix')))
    }
    // Numbers are never corrected: an offered number is another number, so it
    // ranks as fuzzy and says so.
    if (!same.length) {
      nearest.push(...nearestNumbers(points, typed).map(entry(match, 'fuzzy', true)))
    }
  }
  const ordered = [...equal, ...longer, ...nearest]
  const corrected = (candidate: Entry) => candidate.match.rank.matchClass === 'fuzzy'
  // Keyed by street too: two streets' points are two places even if their
  // labels were ever to match.
  const seen = new Set<string>()
  const out: Address[] = []
  for (const candidate of [...ordered.filter((c) => !corrected(c)), ...ordered.filter(corrected)]) {
    const address = toAddress(candidate, qualified.get(candidate.match.id))
    const key = `${address.streetId}|${address.label}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(address)
    if (out.length === limit) break
  }
  return out
}

/**
 * The access points nearest a number the street lacks in the form typed: the
 * same number with another suffix or colour if it has one, else its next
 * number below and its next above. At most ALTERNATIVES, one per form.
 */
function nearestNumbers(points: readonly AccessPoint[], typed: number): AccessPoint[] {
  const numbered = points.filter((p) => p.number !== null).sort(byNumber)
  const same = numbered.filter((p) => p.number === typed)
  if (same.length) {
    const forms = new Map<string, AccessPoint>()
    for (const p of same) {
      const form = `${suffixOf(p)}|${isRed(p.specificita)}`
      if (!forms.has(form)) forms.set(form, p)
    }
    return [...forms.values()].slice(0, ALTERNATIVES)
  }
  const below = numbered.findLast((p) => p.number! < typed)?.number
  const above = numbered.find((p) => p.number! > typed)?.number
  return [below, above]
    .filter((n) => n !== undefined)
    .map((n) => numbered.find((p) => p.number === n)!)
}

function fitsLookup(point: AccessPoint, query: LookupQuery): boolean {
  return (
    (query.number === undefined || point.number === query.number) &&
    (query.suffix === undefined || sameText(point.suffix, query.suffix)) &&
    (query.specificita === undefined || sameSpecificita(point.specificita, query.specificita))
  )
}

function addressLabel(row: StreetRow, point: AccessPoint, qualifier: string): string {
  const suffix = suffixOf(point)
  // "12/A" rather than "12A": ANNCSU suffixes can be digits, and 12 with suffix 1 is not 121.
  const where =
    point.number !== null
      ? `${point.number}${suffix ? `/${suffix}` : ''}${isRed(point.specificita) ? ' rosso' : ''}`
      : point.metrico !== null
        ? `km ${point.metrico}`
        : ''
  return (where ? `${row.name} ${where}` : row.name) + qualifier
}

function toAddress({ match, point, rank, alternative }: Entry, qualifier = ''): Address {
  const { row } = match
  const address: Address = {
    type: 'address',
    codiceIstat: row.codiceIstat,
    comune: row.comune,
    streetId: row.streetId,
    street: row.name,
    id: point.id,
    number: point.number,
    suffix: point.suffix,
    specificita: point.specificita,
    metrico: point.metrico,
    outOfBounds: point.outOfBounds,
    point: [...point.point],
    label: addressLabel(row, point, qualifier),
    score: scoreOf(rank),
    rank: { ...rank },
  }
  if (alternative) address.alternative = true
  return address
}
