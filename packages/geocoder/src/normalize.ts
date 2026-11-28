// Normalizations pinned by geocoding/normalization-vectors.json. The Python
// side (scripts/geocoding_normalize.py) builds the index with the same rules.

/** nfd-strip-marks-lower/1: drops anything but letters, digits, space, ' and -. */
export function foldName(s: string): string {
  return s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N} '-]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** anncsu-odonimo/1: every character but letters, digits, space and - becomes a space. */
export function foldStreet(s: string): string {
  return s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N} -]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// Typed queries often carry the typographic apostrophe, which the index never
// holds, and ß, which ANNCSU spells SS (STRASSE). The data folding keeps ß, as
// the vectors say; only the query is mapped.
const toIndexSpelling = (s: string): string => s.replace(/’/g, "'").replace(/[ßẞ]/g, 'ss')

export const foldQueryName = (s: string): string => foldName(toIndexSpelling(s))

export const foldQueryStreet = (s: string): string => foldStreet(toIndexSpelling(s))
