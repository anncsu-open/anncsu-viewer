import { describe, expect, it } from 'vitest'
import { STREET_TYPES, expandAbbreviations, parseNumber } from '../src/query'

describe('parseNumber', () => {
  it('reads a number with an attached suffix', () => {
    expect(parseNumber('via roma 12a')).toEqual({ street: 'via roma', number: 12, suffix: 'A' })
  })
  it('reads separated suffixes', () => {
    expect(parseNumber('via roma 12 A')).toEqual({ street: 'via roma', number: 12, suffix: 'A' })
    expect(parseNumber('via roma 12/A')).toEqual({ street: 'via roma', number: 12, suffix: 'A' })
    expect(parseNumber('via roma 12 bis')).toEqual({
      street: 'via roma',
      number: 12,
      suffix: 'BIS',
    })
  })
  it('reads the red specificita', () => {
    expect(parseNumber('via roma 10r')).toEqual({
      street: 'via roma',
      number: 10,
      specificita: 'R',
    })
    expect(parseNumber('via roma 10 rosso')).toEqual({
      street: 'via roma',
      number: 10,
      specificita: 'R',
    })
  })
  it('keeps a glued suffix when a red mark follows', () => {
    const expected = { street: 'via roma', number: 12, suffix: 'A', specificita: 'R' }
    expect(parseNumber('via roma 12a rosso')).toEqual(expected)
    expect(parseNumber('via roma 12a r')).toEqual(expected)
    expect(parseNumber('via roma 12/A rosso')).toEqual(expected)
  })
  it('reads a kilometre mark as a string', () => {
    expect(parseNumber('strada provinciale 34 km 12')).toEqual({
      street: 'strada provinciale 34',
      metrico: '12',
    })
  })
  it('does not take a number from the middle of the street name', () => {
    expect(parseNumber('via 4 novembre')).toEqual({ street: 'via 4 novembre' })
  })
  it('keeps a plain number with no street text before it', () => {
    expect(parseNumber('15')).toEqual({ street: '', number: 15 })
  })
  it('takes a number that follows only a street type', () => {
    expect(parseNumber('via 4')).toEqual({ street: 'via', number: 4 })
  })
  it('returns the text unchanged when there is no number', () => {
    expect(parseNumber('via roma')).toEqual({ street: 'via roma' })
    expect(parseNumber('')).toEqual({ street: '' })
  })
  it('reads a suffix of digits after a slash, with or without spaces', () => {
    const expected = { street: 'via fratelli cervi', number: 10, suffix: '1' }
    expect(parseNumber('via fratelli cervi 10/1')).toEqual(expected)
    expect(parseNumber('via fratelli cervi 10 / 1')).toEqual(expected)
    expect(parseNumber('via fratelli cervi 10/ 1')).toEqual(expected)
    expect(parseNumber('via roma 13/28 rosso')).toEqual({
      street: 'via roma',
      number: 13,
      suffix: '28',
      specificita: 'R',
    })
    expect(parseNumber('via roma 12 / A')).toEqual({ street: 'via roma', number: 12, suffix: 'A' })
    // Digits after a space, with no slash, are a number of their own.
    expect(parseNumber('via 4 novembre')).toEqual({ street: 'via 4 novembre' })
    expect(parseNumber('via roma 10 1')).toEqual({ street: 'via roma 10', number: 1 })
  })
  it.each([
    'via roma 1/',
    'via roma 1 /',
    'via roma 1 ro',
    'via roma 1 ros',
    'via roma 1 ross',
    'via roma 1ro',
    'via roma 1 bi',
    'via roma 1/bi',
    'via roma 1 te',
    'via roma 1 qua',
    'via roma 1 quinq',
    'via roma 1 sexi',
  ])('takes an unfinished tail as not typed yet: %s', (text) => {
    expect(parseNumber(text)).toEqual({ street: 'via roma', number: 1 })
  })
  it('keeps a suffix or red mark typed before an unfinished tail', () => {
    expect(parseNumber('via roma 12a ro')).toEqual({ street: 'via roma', number: 12, suffix: 'A' })
    expect(parseNumber('via roma 12 bis ro')).toEqual({
      street: 'via roma',
      number: 12,
      suffix: 'BIS',
    })
  })
  it('keeps a single letter as a suffix or red mark, as typed', () => {
    expect(parseNumber('via roma 1 r')).toEqual({ street: 'via roma', number: 1, specificita: 'R' })
    expect(parseNumber('via roma 1 b')).toEqual({ street: 'via roma', number: 1, suffix: 'B' })
  })
  it('takes "km" with no digits after it as a mark not typed yet', () => {
    expect(parseNumber('via roma km')).toEqual({ street: 'via roma' })
    expect(parseNumber('via roma km.')).toEqual({ street: 'via roma' })
    expect(parseNumber('km')).toEqual({ street: 'km' })
  })
})

describe('expandAbbreviations', () => {
  it.each([
    ['v.le marconi', 'viale marconi'],
    ['p.zza duomo', 'piazza duomo'],
    ['c.so italia', 'corso italia'],
    ['l.go europa', 'largo europa'],
    ['p.le roma', 'piazzale roma'],
    ['v. roma', 'via roma'],
    ['v roma', 'via roma'],
    ['via roma', 'via roma'],
  ])('%s -> %s', (input, expected) => {
    expect(expandAbbreviations(input)).toBe(expected)
  })
})

describe('STREET_TYPES', () => {
  it('holds folded lower-case types', () => {
    expect(STREET_TYPES).toContain('via')
    expect(STREET_TYPES).toContain('localita')
    expect(STREET_TYPES).toContain('contrada')
    expect(STREET_TYPES.every((t) => t === t.toLowerCase())).toBe(true)
  })
})
