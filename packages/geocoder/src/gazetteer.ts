// Searches the comuni of a gazetteer built to the stac-gazetteer index
// contract. A small file is loaded whole and searched in memory, typos
// included; a large one is searched by name prefix over the row-group
// statistics of name_norm, reading only the groups that can hold the prefix.

import { parquetSchema } from 'hyparquet'
import { jaroWinkler } from './fuzzy.js'
import { foldQueryName } from './normalize.js'
import { openIndex, type IndexReader, type ParquetAsset, type ParquetRow } from './parquet.js'
import { compareRank, matchClass, scoreOf, type Rank } from './rank.js'
import { joinOrStart, type SharedRead } from './shared.js'
import type { Collection, IndexAsset } from './stac.js'
import type { Bbox } from './types.js'

export type { Bbox }

/** A comune. */
export interface Place {
  type: 'place'
  /** The codice ISTAT. */
  featureId: string
  /** The primary name, the Italian one for comuni. */
  name: string
  /**
   * The text to show: the name, with the province when another comune of
   * that name is found, or the matched name in another language followed by
   * the primary one.
   */
  label: string
  /** The province. */
  parentName: string | null
  bbox: Bbox
  /** Higher is better. */
  score: number
  rank: Rank
}

export interface SearchOptions {
  /** At most this many places; 10 when omitted. */
  limit?: number
  signal?: AbortSignal
}

export interface Gazetteer {
  /** Comuni whose name matches `text`, one place each, best first. */
  search(text: string, options?: SearchOptions): Promise<Place[]>
  /** The comune with this feature id, under its primary name. */
  get(featureId: string, options?: { signal?: AbortSignal }): Promise<Place | undefined>
}

export interface GazetteerOptions {
  /** The URL of the gazetteer's STAC Collection. */
  url: string
  fetch?: typeof globalThis.fetch
  /** A gazetteer file up to this size is loaded whole; a larger one is read by range. */
  fullLoadBytes?: number
  signal?: AbortSignal
}

export const FULL_LOAD_BYTES = 5 * 1024 * 1024

/** Jaro-Winkler similarity a typo must reach, as in @cngeo/geocoder-core. */
const FUZZY_THRESHOLD = 0.9
const INDEX_ROLE = 'gazetteer-index'
const PROMINENT_ROLE = 'prominent'
const REQUIRED = ['name', 'name_norm', 'feature_id', 'bbox']
const OPTIONAL = ['parent_name', 'name_lang', 'alt_of', 'addresses']
const EXACT: Rank = { matchClass: 'exact' }

/** A gazetteer row in the form the search uses. */
interface Entry {
  name: string
  nameNorm: string
  /** The feature id of the comune: alt_of on an alternate row, feature_id otherwise. */
  featureId: string
  parentName: string | null
  nameLang: string | null
  alternate: boolean
  bbox: Bbox
  /** The comune's addresses, when the gazetteer gives them; more ranks first among equal matches. */
  addresses: number | undefined
}

interface Table {
  entries: Entry[]
  /** The primary row of each comune among the entries. */
  primaries: Map<string, Entry>
}

/** A matched row; `count`, `name` and `id` are what compareRank reads after the rank. */
interface Candidate {
  entry: Entry
  rank: Rank
  count: number | undefined
  name: string
  id: string
}

/** Opens the gazetteer of a STAC Collection. The file itself is read on the first search. */
export async function openGazetteer({
  url,
  fetch,
  fullLoadBytes = FULL_LOAD_BYTES,
  signal,
}: GazetteerOptions): Promise<Gazetteer> {
  const index = await openIndex(url, fetch, { signal })
  if (!index.collection.assets(INDEX_ROLE).length) {
    throw new Error(`${url} has no asset with role ${INDEX_ROLE}`)
  }
  // Whole files in memory, per opened asset, so a reloaded collection starts afresh.
  const tables = new WeakMap<ParquetAsset, Table>()
  // Loads under way: searches that start meanwhile wait for the same load.
  const loads = new Map<ParquetAsset, SharedRead<Table>>()

  const loadWhole = async (file: ParquetAsset, signal: AbortSignal | undefined) => {
    const table = tables.get(file)
    if (table) return table
    const load = async (shared: AbortSignal) => {
      const groups = file.metadata.row_groups.map((_, g) => g)
      const rows = await file.readRows(groups, { columns: columnsOf(file), signal: shared })
      const loaded = tables.get(file) ?? toTable(rows)
      tables.set(file, loaded)
      return loaded
    }
    return joinOrStart(loads, file, load, signal)
  }

  const isWhole = (file: ParquetAsset) => fileSize(file) <= fullLoadBytes

  const searchFile = async (
    query: string,
    limit: number,
    signal: AbortSignal | undefined,
  ): Promise<Place[]> => {
    const file = await openAsset(index, mainAsset, signal)
    if (isWhole(file)) {
      const table = await loadWhole(file, signal)
      const found = matchAll(table.entries, query, false)
      return toPlaces(found.length ? found : fuzzy(table.entries, query), table.primaries, limit)
    }
    // Word prefixes, substrings and typos can sit in any row group, so by
    // range only the start of the name is searched.
    const groups = file.groupsWhere('name_norm', (min, max) =>
      mayHoldPrefix(String(min), String(max), query),
    )
    const table = toTable(await file.readRows(groups, { columns: columnsOf(file), signal }))
    const found = matchAll(table.entries, query, true)
    if (found.length || !prominentAsset(index.collection)) {
      return toPlaces(found, table.primaries, limit)
    }
    const prominent = await loadWhole(await openAsset(index, prominentAsset, signal), signal)
    return toPlaces(fuzzy(prominent.entries, query), prominent.primaries, limit)
  }

  const getFromFile = async (featureId: string, signal: AbortSignal | undefined) => {
    const file = await openAsset(index, mainAsset, signal)
    let primaries: Map<string, Entry>
    if (isWhole(file)) {
      primaries = (await loadWhole(file, signal)).primaries
    } else {
      // The file is sorted by name, so the groups whose feature_id range
      // holds the code can be many; their statistics still skip some.
      const groups = file.groupsWhere(
        'feature_id',
        (min, max) => String(min) <= featureId && featureId <= String(max),
      )
      primaries = toTable(
        await file.readRows(groups, { columns: columnsOf(file), signal }),
      ).primaries
    }
    const primary = primaries.get(featureId)
    return primary && toPlace(primary, primary, EXACT, false)
  }

  return {
    async search(text, { limit = 10, signal } = {}) {
      signal?.throwIfAborted()
      const query = foldQueryName(text)
      if (!query || !(limit > 0)) return []
      const places = await index.run(() => searchFile(query, limit, signal), { signal })
      // Without a request to make, an abort would otherwise go unnoticed.
      signal?.throwIfAborted()
      return places
    },

    async get(featureId, { signal } = {}) {
      signal?.throwIfAborted()
      const place = await index.run(() => getFromFile(featureId, signal), { signal })
      signal?.throwIfAborted()
      return place
    },
  }
}

/** The searched asset: the first gazetteer index that is not a prominent subset, if any. */
function mainAsset(collection: Collection): IndexAsset | undefined {
  const assets = collection.assets(INDEX_ROLE)
  return assets.find((a) => !a.roles.includes(PROMINENT_ROLE)) ?? assets[0]
}

/**
 * The prominent subset that typos are searched in when the main asset is read
 * by range. It must be another asset: the main one, even if marked prominent,
 * is too large to load whole.
 */
function prominentAsset(collection: Collection): IndexAsset | undefined {
  const main = mainAsset(collection)
  return collection
    .assets(INDEX_ROLE)
    .find((a) => a.roles.includes(PROMINENT_ROLE) && a.key !== main?.key)
}

/** Opens the asset `pick` chooses in the collection as loaded now, which a reload can change. */
function openAsset(
  index: IndexReader,
  pick: (collection: Collection) => IndexAsset | undefined,
  signal: AbortSignal | undefined,
): Promise<ParquetAsset> {
  const asset = pick(index.collection)
  if (!asset) throw new Error(`${index.collection.url} has no asset with role ${INDEX_ROLE}`)
  return index.open((a) => a.key === asset.key, { signal })
}

/** The file size from the collection or, without `file:size`, from the footer. */
function fileSize(file: ParquetAsset): number {
  if (file.asset.size !== undefined) return file.asset.size
  return file.metadata.row_groups.reduce(
    (sum, group) => sum + Number(group.total_compressed_size ?? group.total_byte_size),
    0,
  )
}

/** The columns the search reads: those the contract requires, and the optional ones present. */
function columnsOf(file: ParquetAsset): string[] {
  const present = new Set(parquetSchema(file.metadata).children.map((c) => c.element.name))
  const missing = REQUIRED.filter((c) => !present.has(c))
  if (missing.length) throw new Error(`${file.asset.url} has no column ${missing.join(', ')}`)
  return [...REQUIRED, ...OPTIONAL.filter((c) => present.has(c))]
}

/**
 * Whether a row group whose name_norm runs from `min` to `max` can hold a
 * name starting with `prefix`. Such names sort from `prefix` up to the first
 * string that does not start with it, so the group must reach `prefix`, and
 * start before it or with it.
 */
function mayHoldPrefix(min: string, max: string, prefix: string): boolean {
  // JavaScript compares UTF-16 code units and Parquet statistics UTF-8 bytes;
  // the two orders agree for every character below U+10000, which covers folded names.
  return max >= prefix && (min <= prefix || min.startsWith(prefix))
}

function toTable(rows: readonly Readonly<ParquetRow>[]): Table {
  const entries = rows.map(toEntry)
  const primaries = new Map<string, Entry>()
  for (const entry of entries) {
    if (!entry.alternate && !primaries.has(entry.featureId)) primaries.set(entry.featureId, entry)
  }
  return { entries, primaries }
}

function toEntry(row: Readonly<ParquetRow>): Entry {
  const bbox = row.bbox as Partial<Record<'xmin' | 'ymin' | 'xmax' | 'ymax', number>> | null
  const altOf = row.alt_of ?? null
  return {
    name: String(row.name),
    nameNorm: String(row.name_norm),
    featureId: String(altOf ?? row.feature_id),
    parentName: typeof row.parent_name === 'string' ? row.parent_name : null,
    nameLang: typeof row.name_lang === 'string' && row.name_lang ? row.name_lang : null,
    alternate: altOf !== null,
    bbox: [Number(bbox?.xmin), Number(bbox?.ymin), Number(bbox?.xmax), Number(bbox?.ymax)],
    // Every row has a count once the file has the column, so the order stays consistent.
    addresses: 'addresses' in row ? Number(row.addresses ?? 0) : undefined,
  }
}

/** Rows matching `query` by any class but fuzzy, or by exact and prefix only. */
function matchAll(entries: readonly Entry[], query: string, prefixOnly: boolean): Candidate[] {
  const found: Candidate[] = []
  for (const entry of entries) {
    const matched = matchClass(entry.nameNorm, query)
    if (!matched || (prefixOnly && matched !== 'exact' && matched !== 'prefix')) continue
    found.push(candidate(entry, { matchClass: matched }))
  }
  return found
}

function fuzzy(entries: readonly Entry[], query: string): Candidate[] {
  const found: Candidate[] = []
  for (const entry of entries) {
    const similarity = jaroWinkler(query, entry.nameNorm)
    if (similarity < FUZZY_THRESHOLD) continue
    found.push(candidate(entry, { matchClass: 'fuzzy', similarity }))
  }
  return found
}

function candidate(entry: Entry, rank: Rank): Candidate {
  return { entry, rank, count: entry.addresses, name: entry.name, id: entry.featureId }
}

/**
 * One place per comune, from its best row; on a tie the primary row wins.
 * A comune whose primary row was not read takes its name from the alternate
 * that matched.
 */
function toPlaces(
  found: Candidate[],
  primaries: ReadonlyMap<string, Entry>,
  limit: number,
): Place[] {
  found.sort((a, b) => compareRank(a, b) || Number(a.entry.alternate) - Number(b.entry.alternate))
  const best = new Map<string, Candidate>()
  for (const candidate of found) if (!best.has(candidate.id)) best.set(candidate.id, candidate)
  const chosen = [...best.values()].map((c) => ({ ...c, primary: primaries.get(c.id) ?? c.entry }))
  // Homonyms are counted before the limit, so a lone Castro still shows its province.
  const named = new Map<string, number>()
  for (const { primary } of chosen) {
    named.set(primary.nameNorm, (named.get(primary.nameNorm) ?? 0) + 1)
  }
  return chosen
    .slice(0, limit)
    .map((c) => toPlace(c.entry, c.primary, c.rank, named.get(c.primary.nameNorm)! > 1))
}

function toPlace(matched: Entry, primary: Entry, rank: Rank, homonym: boolean): Place {
  // A name in another language comes first, with the primary one after it.
  // The spelling with a space for an apostrophe has no language, so it shows the primary name.
  const otherLanguage = matched !== primary && matched.nameLang !== null
  const notes = [otherLanguage ? primary.name : null, homonym ? primary.parentName : null]
  const qualifiers = notes.filter((note): note is string => !!note)
  const head = otherLanguage ? matched.name : primary.name
  return {
    type: 'place',
    featureId: primary.featureId,
    name: primary.name,
    label: qualifiers.length ? `${head} (${qualifiers.join(', ')})` : head,
    parentName: primary.parentName,
    bbox: [...primary.bbox],
    score: scoreOf(rank),
    rank: { ...rank },
  }
}
