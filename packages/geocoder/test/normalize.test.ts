import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { foldName, foldQueryName, foldQueryStreet, foldStreet } from '../src/normalize'

const vectors = JSON.parse(
  readFileSync(new URL('../../../geocoding/normalization-vectors.json', import.meta.url), 'utf8'),
) as Record<string, [string, string][]>

describe('shared normalization vectors', () => {
  it.each(vectors['nfd-strip-marks-lower/1'])('foldName(%j) = %j', (input, expected) => {
    expect(foldName(input)).toBe(expected)
  })
  it.each(vectors['anncsu-odonimo/1'])('foldStreet(%j) = %j', (input, expected) => {
    expect(foldStreet(input)).toBe(expected)
  })
})

describe('query folding', () => {
  it('maps the typographic apostrophe before folding a name', () => {
    expect(foldQueryName('Sant’Ambrogio')).toBe(foldName("Sant'Ambrogio"))
    expect(foldQueryName('Sant’Ambrogio')).toBe("sant'ambrogio")
  })
  it('maps the typographic apostrophe before folding a street', () => {
    expect(foldQueryStreet('Via D’Annunzio')).toBe('via d annunzio')
  })
  it('maps ß to ss before folding, since ANNCSU spells STRASSE', () => {
    expect(foldQueryStreet('Museumstraße')).toBe('museumstrasse')
    expect(foldQueryStreet('GROẞE GASSE')).toBe('grosse gasse')
    expect(foldQueryName('Großer')).toBe('grosser')
  })
  it('keeps ß when folding the data, as the vectors say', () => {
    expect(foldStreet('Hauptstraße')).toBe('hauptstraße')
    expect(foldName('Hauptstraße')).toBe('hauptstraße')
  })
})
