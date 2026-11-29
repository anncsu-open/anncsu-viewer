// Typo tolerance on folded strings: Jaro-Winkler for comune names, Damerau-Levenshtein for streets.

import { STREET_TYPES } from './query.js'

/** Standard Jaro-Winkler similarity (prefix scale 0.1, common prefix up to 4), in [0, 1]. */
export function jaroWinkler(a: string, b: string): number {
  if (a === b) return 1
  if (!a.length || !b.length) return 0
  const window = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1)
  const aMatched = new Array<boolean>(a.length).fill(false)
  const bMatched = new Array<boolean>(b.length).fill(false)
  let matches = 0
  for (let i = 0; i < a.length; i++) {
    const lo = Math.max(0, i - window)
    const hi = Math.min(b.length - 1, i + window)
    for (let j = lo; j <= hi; j++) {
      if (!bMatched[j] && a[i] === b[j]) {
        aMatched[i] = true
        bMatched[j] = true
        matches++
        break
      }
    }
  }
  if (matches === 0) return 0
  let transpositions = 0
  let k = 0
  for (let i = 0; i < a.length; i++) {
    if (!aMatched[i]) continue
    while (!bMatched[k]) k++
    if (a[i] !== b[k]) transpositions++
    k++
  }
  const m = matches
  const jaro = (m / a.length + m / b.length + (m - transpositions / 2) / m) / 3
  let prefix = 0
  while (prefix < 4 && prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++
  return jaro + prefix * 0.1 * (1 - jaro)
}

/**
 * Optimal string alignment distance: insert, delete, substitute and swap of
 * adjacent letters each cost 1. Gives up early and returns max + 1 once the
 * distance is known to exceed max.
 */
export function damerauLevenshtein(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1
  let prev2: number[] = []
  let prev: number[] = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const cur: number[] = [i]
    let rowMin = i
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      let d = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d = Math.min(d, prev2[j - 2] + 1)
      }
      cur.push(d)
      if (d < rowMin) rowMin = d
    }
    // A swap reads from two rows back, so stop only when this row and the previous one
    // are both above max.
    if (rowMin > max && Math.min(...prev) > max) return max + 1
    prev2 = prev
    prev = cur
  }
  return Math.min(prev[b.length], max + 1)
}

/** Errors a street word may carry: none under 4 letters, one for 4 to 7, two from 8. */
export function allowedErrors(word: string): 0 | 1 | 2 {
  if (word.length < 4) return 0
  return word.length < 8 ? 1 : 2
}

/**
 * Matches query words against name words. Each query word takes a distinct name
 * word, in order; name words may be skipped (the street type the user left out).
 * The last query word compares against a same-length prefix when lastIsPrefix.
 * Returns the fewest total errors over all alignments, or null.
 */
export function matchWords(
  query: string[],
  name: string[],
  opts: { lastIsPrefix: boolean },
): { errors: number } | null {
  const q = query.length
  const n = name.length
  const cost = (qi: number, ni: number): number | null => {
    const word = query[qi]
    const allowed = allowedErrors(word)
    const target = opts.lastIsPrefix && qi === q - 1 ? name[ni].slice(0, word.length) : name[ni]
    const d = damerauLevenshtein(word, target, allowed)
    return d <= allowed ? d : null
  }
  // best[qi][ni]: fewest errors placing query words qi.. using name words ni.. only.
  const best: (number | null)[][] = Array.from({ length: q + 1 }, () => new Array<number | null>(n + 1).fill(null))
  for (let ni = 0; ni <= n; ni++) best[q][ni] = 0
  for (let qi = q - 1; qi >= 0; qi--) {
    for (let ni = n - 1; ni >= 0; ni--) {
      let result = best[qi][ni + 1]
      const c = cost(qi, ni)
      const rest = best[qi + 1][ni + 1]
      if (c !== null && rest !== null && (result === null || c + rest < result)) result = c + rest
      best[qi][ni] = result
    }
  }
  const total = best[0][0]
  return total === null ? null : { errors: total }
}

/**
 * Returns the street type within one error of the word, or null when none is
 * or when two types tie at the best distance.
 */
export function matchStreetType(word: string): string | null {
  let bestType: string | null = null
  let bestDistance = 2
  let tied = false
  for (const type of STREET_TYPES) {
    const d = damerauLevenshtein(word, type, 1)
    if (d > 1) continue
    if (d < bestDistance) {
      bestDistance = d
      bestType = type
      tied = false
    } else if (d === bestDistance) {
      tied = true
    }
  }
  return tied ? null : bestType
}
