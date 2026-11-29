import { describe, expect, it } from 'vitest'
import {
  allowedErrors,
  damerauLevenshtein,
  jaroWinkler,
  matchStreetType,
  matchWords,
} from '../src/fuzzy'

describe('jaroWinkler', () => {
  it('scores transposed letters high', () => {
    expect(jaroWinkler('vacnoe', 'vacone')).toBeGreaterThanOrEqual(0.94)
    expect(jaroWinkler('rmoa', 'roma')).toBeGreaterThanOrEqual(0.9)
    expect(jaroWinkler('mialno', 'milano')).toBeGreaterThanOrEqual(0.95)
  })
  it('handles identical, empty and unrelated strings', () => {
    expect(jaroWinkler('roma', 'roma')).toBe(1)
    expect(jaroWinkler('', 'roma')).toBe(0)
    expect(jaroWinkler('', '')).toBe(1)
    expect(jaroWinkler('abc', 'xyz')).toBe(0)
  })
})

describe('damerauLevenshtein', () => {
  it('counts an adjacent swap as one error', () => {
    expect(damerauLevenshtein('giovnani', 'giovanni', 2)).toBe(1)
    expect(damerauLevenshtein('sna', 'san', 2)).toBe(1)
  })
  it('counts insertions, deletions and substitutions', () => {
    expect(damerauLevenshtein('roma', 'rome', 2)).toBe(1)
    expect(damerauLevenshtein('roma', 'rom', 2)).toBe(1)
    expect(damerauLevenshtein('roma', 'romaa', 2)).toBe(1)
    expect(damerauLevenshtein('roma', 'roma', 2)).toBe(0)
  })
  it('returns a value above max once the distance exceeds it', () => {
    expect(damerauLevenshtein('abcdef', 'uvwxyz', 2)).toBeGreaterThan(2)
    expect(damerauLevenshtein('a', 'abcdef', 1)).toBeGreaterThan(1)
  })
})

describe('allowedErrors', () => {
  it('follows the length bands', () => {
    expect(allowedErrors('san')).toBe(0)
    expect(allowedErrors('roma')).toBe(1)
    expect(allowedErrors('giovan')).toBe(1)
    expect(allowedErrors('marconi')).toBe(1)
    expect(allowedErrors('giovanni')).toBe(2)
  })
})

describe('matchWords', () => {
  const name = ['via', 'san', 'giovanni']
  it('sums the errors of the best alignment', () => {
    expect(matchWords(['san', 'giovnani'], name, { lastIsPrefix: false })).toEqual({ errors: 1 })
    expect(matchWords(['san', 'giovanni'], name, { lastIsPrefix: false })).toEqual({ errors: 0 })
  })
  it('lets the last word be a prefix', () => {
    expect(matchWords(['san', 'giov'], name, { lastIsPrefix: true })).toEqual({ errors: 0 })
    expect(matchWords(['san', 'giov'], name, { lastIsPrefix: false })).toBeNull()
  })
  it('allows an error inside the prefix', () => {
    expect(matchWords(['san', 'giovn'], name, { lastIsPrefix: true })).toEqual({ errors: 1 })
  })
  it('allows no error on short words', () => {
    expect(matchWords(['sna', 'giovanni'], name, { lastIsPrefix: false })).toBeNull()
  })
  it('keeps the query order and uses each name word once', () => {
    expect(matchWords(['giovanni', 'san'], name, { lastIsPrefix: false })).toBeNull()
    expect(matchWords(['san', 'san'], name, { lastIsPrefix: false })).toBeNull()
  })
  it('returns null when a query word has no match or there are more words than the name', () => {
    expect(
      matchWords(['via', 'roma', 'nova', 'x'], ['via', 'roma'], { lastIsPrefix: false }),
    ).toBeNull()
    expect(matchWords(['milano'], name, { lastIsPrefix: false })).toBeNull()
  })
  it('matches the empty query with no errors', () => {
    expect(matchWords([], name, { lastIsPrefix: true })).toEqual({ errors: 0 })
  })
  it('picks the cheaper alignment', () => {
    expect(matchWords(['roma'], ['rome', 'roma'], { lastIsPrefix: false })).toEqual({ errors: 0 })
  })
})

describe('matchStreetType', () => {
  it('corrects one error at any length', () => {
    expect(matchStreetType('vai')).toBe('via')
    expect(matchStreetType('piazaz')).toBe('piazza')
    expect(matchStreetType('via')).toBe('via')
  })
  it('returns null when nothing is close enough', () => {
    expect(matchStreetType('xyz')).toBeNull()
    expect(matchStreetType('roma')).toBeNull()
  })
  it('returns null when two types tie at the best distance', () => {
    // "corto" is one substitution from both "corso" and "corte".
    expect(matchStreetType('corto')).toBeNull()
  })
  it('prefers an exact type over a neighbour', () => {
    expect(matchStreetType('corte')).toBe('corte')
  })
})
