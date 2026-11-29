// Reads free text that can name a comune, a street in it and a house number,
// as the viewer's search box gets it: "Vacone, Via San Giovanni 1", "Vacone
// Via San Giovanni 1", "Via San Giovanni 1, Vacone", "Via San Giovanni 1
// Vacone", or a comune alone. The comuni come from the gazetteer, the streets
// and numbers from the address index of each comune found.

import type { Address, Addresses, Street } from './addresses.js'
import { matchStreetType } from './fuzzy.js'
import type { Gazetteer, Place } from './gazetteer.js'
import { foldQueryName, foldQueryStreet } from './normalize.js'
import { expandAbbreviations, parseNumber, STREET_TYPES, type ParsedNumber } from './query.js'
import { compareRank, MATCH_CLASSES, type Rank } from './rank.js'

/** What a street or address found through a comune named in the text carries. */
export interface InComune {
  /**
   * How the comune part of the text matched the comune. This is the marker
   * of a corrected comune name: `matchClass: 'fuzzy'`, with its similarity,
   * when the comune part had a typo, so the caller can say which comune it
   * took ("Forse cercavi Vacone"). The result's own `rank` and `score` are
   * those of the street and number inside the comune.
   */
  comuneMatch: Rank
}

/**
 * A comune, or a street or address in a comune the text named. A street or
 * address label ends with ", <comune>", and " (<province>)" when the text
 * matched two comuni of that name.
 */
export type Suggestion = Place | (Street & InComune) | (Address & InComune)

export interface SuggestOptions {
  /** At most this many results; 10 when omitted. */
  limit?: number
  signal?: AbortSignal
}

export interface Geocoder {
  /**
   * Streets or addresses when the text names a comune and something in it.
   * The comune part is taken from either side of a comma, from the words
   * before a street type, or from the last words of a text that starts with
   * a street type. Otherwise comuni: the one named when nothing in it
   * matched, those to choose from when the name is unclear, or those the
   * whole text matches. An aborted call rejects with the AbortError and
   * returns nothing.
   */
  suggest(text: string, options?: SuggestOptions): Promise<Suggestion[]>
}

export interface GeocoderOptions {
  gazetteer: Gazetteer
  addresses: Addresses
}

/** At most this many comuni are searched for one text, homonyms included, to bound the requests. */
const MAX_COMUNI = 3
/** A corrected comune name at least this similar is taken among several. */
const CLEAR_SIMILARITY = 0.94
/** Comuni asked of the gazetteer for a part of the text. */
const CANDIDATES = 10

/** A comune and the text to search in it. */
interface Reading {
  comune: Place
  address: string
}

/** What the comune part of the text gives: comuni to search, or places to choose from. */
interface ComuniFound {
  comuni: Place[]
  offers: Place[]
}

type InComuneResult = (Street | Address) & InComune

export function createGeocoder({ gazetteer, addresses }: GeocoderOptions): Geocoder {
  /**
   * The comuni a part of the text names. Exact names are taken, or else the
   * names that start with it. A typo is taken when every close comune has
   * the same name (homonyms) or the closest reaches CLEAR_SIMILARITY;
   * otherwise the comuni are offered to choose from, as are names that only
   * contain the text. A part of one letter, or one that starts with a street
   * type, is most likely the street being typed ("Vacone, v", "Vacone,
   * via"): it is taken only when it is a comune's whole name ("Viale").
   */
  const comuniNamed = async (
    part: string,
    signal: AbortSignal | undefined,
  ): Promise<ComuniFound> => {
    const found = await gazetteer.search(part, { limit: CANDIDATES, signal })
    if (letters(part) < 2 || startsWithStreetType(part)) {
      return { comuni: found.filter((p) => p.rank.matchClass === 'exact'), offers: [] }
    }
    const best = found[0]
    if (!best) return { comuni: [], offers: [] }
    const { matchClass, similarity = 1 } = best.rank
    if (matchClass === 'exact' || matchClass === 'prefix') {
      return { comuni: found.filter((p) => p.rank.matchClass === matchClass), offers: [] }
    }
    if (matchClass === 'fuzzy') {
      const named = found.filter((p) => p.name === best.name)
      if (named.length === found.length || similarity >= CLEAR_SIMILARITY) {
        return { comuni: named, offers: [] }
      }
    }
    return { comuni: [], offers: found }
  }

  /**
   * "A, B": A as the comune and B as the address, and B as the comune and A
   * as the address. Only the readings whose comune matched best are kept, so
   * "Roma, Sa" does not also search the comuni starting with "Sa".
   */
  const commaReadings = async (
    text: string,
    signal: AbortSignal | undefined,
  ): Promise<{ readings: Reading[]; offers: Place[] }> => {
    // A trailing comma, or two in a row, set nothing apart.
    const parts = text
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
    if (parts.length < 2) return { readings: [], offers: [] }
    const splits: [string, string][] = [
      [parts[0]!, parts.slice(1).join(', ')],
      [parts.at(-1)!, parts.slice(0, -1).join(', ')],
    ]
    const found: (ComuniFound & { address: string })[] = []
    // One after the other: the first search may load the gazetteer, and a
    // second one at the same time would load it again.
    for (const [comunePart, address] of splits) {
      if (!foldQueryName(comunePart) || !foldQueryStreet(address)) continue
      found.push({ ...(await comuniNamed(comunePart, signal)), address })
    }
    const classes = found.flatMap((f) => f.comuni.map(classOf))
    const best = Math.min(...classes)
    const readings = found.flatMap(({ comuni, address }) =>
      comuni.filter((c) => classOf(c) === best).map((comune) => ({ comune, address })),
    )
    return { readings, offers: readings.length ? [] : found.flatMap((f) => f.offers) }
  }

  /**
   * With no comma setting the comune apart, and a text that is no comune's
   * name or start of one: the longest run of leading words that is exactly a
   * comune's name, when the words after it start with a street type.
   */
  const leadingComune = async (
    text: string,
    signal: AbortSignal | undefined,
  ): Promise<Reading[]> => {
    const words = text.split(/\s+/)
    for (let n = words.length - 1; n >= 1; n--) {
      const address = words.slice(n).join(' ')
      if (!startsWithStreetType(address)) continue
      const found = await gazetteer.search(words.slice(0, n).join(' '), {
        limit: CANDIDATES,
        signal,
      })
      const comuni = found.filter((p) => p.rank.matchClass === 'exact')
      if (comuni.length) return comuni.map((comune) => ({ comune, address }))
    }
    return []
  }

  /**
   * The same with the comune last, in a text that starts with a street type:
   * the longest run of trailing words that is exactly a comune's name, when
   * a street type and at least one more word come before it ("Via Tuscolana
   * 34 Roma"). A street type and one word stay a street: in "Via Roma" Roma
   * is the street's name. A run starting with a number names no comune.
   */
  const trailingComune = async (
    text: string,
    signal: AbortSignal | undefined,
  ): Promise<Reading[]> => {
    if (!startsWithStreetType(text)) return []
    const words = text.split(/\s+/)
    for (let n = 2; n < words.length; n++) {
      if (letters(words[n]!) === 0) continue
      const found = await gazetteer.search(words.slice(n).join(' '), {
        limit: CANDIDATES,
        signal,
      })
      const comuni = found.filter((p) => p.rank.matchClass === 'exact')
      const address = words.slice(0, n).join(' ')
      if (comuni.length) return comuni.map((comune) => ({ comune, address }))
    }
    return []
  }

  /**
   * The streets and addresses of every reading, labelled with their comune.
   * `homonyms` are the names of more than one comune the text matched.
   */
  const inComuni = async (
    readings: readonly Reading[],
    homonyms: ReadonlySet<string>,
    limit: number,
    signal: AbortSignal | undefined,
  ): Promise<InComuneResult[]> => {
    const lists = await Promise.all(
      readings.map((r) => addresses.suggest(r.comune.featureId, r.address, { limit, signal })),
    )
    const labelled = lists.map((list, i) => {
      const { comune, address } = readings[i]!
      const tier = tiers(list, address)
      return list.map((result, j) => ({
        result: inComune(result, comune, homonyms.has(comune.name)),
        tier: tier[j]!,
      }))
    })
    const seen = new Set<string>()
    const out: InComuneResult[] = []
    for (const result of interleave(labelled)) {
      const key = `${result.type}|${result.codiceIstat}|${result.streetId}|${result.label}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push(result)
      if (out.length === limit) break
    }
    return out
  }

  /** The results in the comuni read, or those comuni when nothing in them matches. */
  const inReadComuni = async (
    readings: readonly Reading[],
    limit: number,
    signal: AbortSignal | undefined,
  ): Promise<Suggestion[]> => {
    const named = uniqueReadings(readings)
    const chosen = named.slice(0, MAX_COMUNI)
    // Counted before the cap: a Castro left out still makes the other one ambiguous.
    const found = await inComuni(chosen, homonymsOf(named), limit, signal)
    if (found.length) return found
    return uniquePlaces(chosen.map((r) => r.comune)).slice(0, limit)
  }

  const search = async (
    text: string,
    limit: number,
    signal: AbortSignal | undefined,
  ): Promise<Suggestion[]> => {
    if (text.includes(',')) {
      const { readings, offers } = await commaReadings(text, signal)
      if (readings.length) return inReadComuni(readings, limit, signal)
      if (offers.length) return uniquePlaces(offers).slice(0, limit)
      // As in the viewer's rules, a comma that sets no comune apart can sit
      // inside the address: "Vacone Via San Giovanni, 1".
    }
    const whole = await gazetteer.search(text, { limit, signal })
    // A comune's name, or its start, stays whole even when one of its words
    // looks like a street type: "Laino Borgo", "Sesto Cale".
    const named = whole[0]?.rank.matchClass
    if (named === 'exact' || named === 'prefix') return whole
    let readings = await leadingComune(text, signal)
    if (!readings.length) readings = await trailingComune(text, signal)
    return readings.length ? inReadComuni(readings, limit, signal) : whole
  }

  return {
    async suggest(text, { limit = 10, signal } = {}) {
      signal?.throwIfAborted()
      const trimmed = text.trim()
      if (!foldQueryName(trimmed) || !(limit > 0)) return []
      const found = await search(trimmed, limit, signal)
      // The searches may answer from memory, or be ones that ignore the
      // signal: an aborted call must not return what it found.
      signal?.throwIfAborted()
      return found
    },
  }
}

const classOf = (place: Place) => MATCH_CLASSES.indexOf(place.rank.matchClass)

/** How many letters the text has, digits and punctuation left out. */
const letters = (text: string) => foldQueryName(text).replace(/[^\p{L}]/gu, '').length

/** Whether the text starts with a street type, typed in full, abbreviated or with one typo. */
function startsWithStreetType(text: string): boolean {
  const first = foldQueryStreet(expandAbbreviations(text)).split(/[ -]+/)[0]
  return !!first && (STREET_TYPES.includes(first) || matchStreetType(first) !== null)
}

/** One reading per comune and folded text, the first. */
function uniqueReadings(readings: readonly Reading[]): Reading[] {
  const seen = new Set<string>()
  return readings.filter((r) => {
    const key = `${r.comune.featureId}|${foldQueryStreet(r.address)}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** The names that more than one comune of the readings has. */
function homonymsOf(readings: readonly Reading[]): Set<string> {
  const codes = new Map<string, Set<string>>()
  for (const { comune } of readings) {
    codes.set(comune.name, (codes.get(comune.name) ?? new Set()).add(comune.featureId))
  }
  return new Set([...codes].filter(([, ids]) => ids.size > 1).map(([name]) => name))
}

function uniquePlaces(places: readonly Place[]): Place[] {
  const seen = new Set<string>()
  return places.filter((p) => !seen.has(p.featureId) && !!seen.add(p.featureId))
}

/**
 * A street or address of the address index, with its comune in the label
 * and the comune's match. Its own label is shown as is: it carries the
 * range that tells two same-name streets apart.
 */
function inComune(result: Street | Address, comune: Place, homonym: boolean): InComuneResult {
  const where = homonym ? `${comune.name} (${comune.parentName ?? comune.featureId})` : comune.name
  return {
    ...result,
    comune: result.comune ?? comune.name,
    label: `${result.label}, ${where}`,
    comuneMatch: { ...comune.rank },
  }
}

/**
 * Where each result of one comune's list goes when the lists of several
 * comuni are merged: 0 for an address with the number typed, 1 for a longer
 * number, 2 for the rest (numbers offered in place of the one typed, and the
 * numbers of a street found by a typo). A street takes the tier of the result
 * before it, so each list keeps its order. Without a number, all are 0.
 */
function tiers(list: readonly (Street | Address)[], text: string): number[] {
  const parsed = parseNumber(expandAbbreviations(text))
  let tier = 0
  return list.map((result) => (tier = Math.max(tier, tierOf(result, parsed))))
}

function tierOf(result: Street | Address, parsed: ParsedNumber): number {
  if (result.type === 'street') return 0
  if (result.rank.matchClass === 'fuzzy') return 2
  const typed =
    parsed.metrico !== undefined
      ? result.metrico === parsed.metrico
      : result.number === parsed.number
  return typed ? 0 : 1
}

/**
 * Merges the lists of several comuni, keeping the order of each: the lower
 * tier first, so the number typed in any comune comes before the longer
 * numbers of another, then the better rank and, between equal ranks, the
 * list that gave fewer so far, so that the limit leaves each comune its share.
 */
function interleave<T extends { rank: Rank }>(
  lists: readonly (readonly { result: T; tier: number }[])[],
): T[] {
  const taken = lists.map(() => 0)
  const head = (i: number) => lists[i]![taken[i]!]!
  const key = (i: number) => ({ rank: head(i).result.rank, name: '', id: 0 })
  const before = (i: number, j: number) =>
    (head(i).tier - head(j).tier || compareRank(key(i), key(j)) || taken[i]! - taken[j]!) < 0
  const out: T[] = []
  for (;;) {
    let pick = -1
    for (let i = 0; i < lists.length; i++) {
      if (taken[i]! >= lists[i]!.length) continue
      if (pick < 0 || before(i, pick)) pick = i
    }
    if (pick < 0) return out
    out.push(lists[pick]![taken[pick]++]!.result)
  }
}
