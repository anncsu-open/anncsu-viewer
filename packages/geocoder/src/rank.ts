// How a name matched a query, and the order results take from it. Comuni use
// it here; streets and the combined search use the same order.

/** The match classes, best first. */
export const MATCH_CLASSES = ['exact', 'prefix', 'wordPrefix', 'substring', 'fuzzy'] as const

export type MatchClass = (typeof MATCH_CLASSES)[number]

export interface Rank {
  matchClass: MatchClass
  /** For a fuzzy match, how close the name is, from 0 to 1; taken as 1 when absent. */
  similarity?: number
}

/**
 * What compareRank looks at: the rank, how large the place is, the name that
 * matched, and an id that breaks ties.
 */
export interface RankKey {
  rank: Rank
  name: string
  /** The comune's feature id, a street id, or another stable key. */
  id: string | number | bigint
  /**
   * How large the place is: the addresses of a comune, the access points of
   * a street. Compared only when both keys have it.
   */
  count?: number
}

// Characters after which a word starts, in names folded by either normalization.
const WORD_BREAK = new Set([' ', '-', "'"])

/**
 * The class of a match of `query` on `name`, both folded the same way:
 * the whole name, its start, the start of a later word, or any other part.
 * Undefined when the name does not contain the query.
 */
export function matchClass(name: string, query: string): Exclude<MatchClass, 'fuzzy'> | undefined {
  if (!query) return undefined
  if (name === query) return 'exact'
  if (name.startsWith(query)) return 'prefix'
  let at = name.indexOf(query, 1)
  if (at < 0) return undefined
  for (; at > 0; at = name.indexOf(query, at + 1)) {
    if (WORD_BREAK.has(name[at - 1]!)) return 'wordPrefix'
  }
  return 'substring'
}

/**
 * Orders by match class, then by similarity among fuzzy matches, then the
 * larger count, then the shorter name, then the id, so that equal matches
 * come out in a stable order. "gen" lists Genova before Genga, and "via" in
 * a comune its longest streets first.
 */
export function compareRank(a: RankKey, b: RankKey): number {
  const byClass =
    MATCH_CLASSES.indexOf(a.rank.matchClass) - MATCH_CLASSES.indexOf(b.rank.matchClass)
  if (byClass) return byClass
  if (a.rank.matchClass === 'fuzzy') {
    const bySimilarity = (b.rank.similarity ?? 1) - (a.rank.similarity ?? 1)
    if (bySimilarity) return bySimilarity
  }
  const byCount = a.count !== undefined && b.count !== undefined ? b.count - a.count : 0
  return byCount || a.name.length - b.name.length || compareIds(a.id, b.id)
}

function compareIds(a: RankKey['id'], b: RankKey['id']): number {
  // Codes such as "016065" compare as text; numbers and bigints compare by value.
  const [x, y] = typeof a === 'string' || typeof b === 'string' ? [String(a), String(b)] : [a, b]
  return x < y ? -1 : x > y ? 1 : 0
}

const CLASS_SCORE: Record<MatchClass, number> = {
  exact: 1,
  prefix: 0.8,
  wordPrefix: 0.6,
  substring: 0.4,
  fuzzy: 0.2,
}

/**
 * A number for the rank, higher for a better one, from 0 to 1. A fuzzy
 * match scores below every other class, and lower the less similar it is.
 */
export function scoreOf(rank: Rank): number {
  const base = CLASS_SCORE[rank.matchClass]
  return rank.matchClass === 'fuzzy' ? base * (rank.similarity ?? 1) : base
}
