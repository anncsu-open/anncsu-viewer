// Query parsing: street types, abbreviations and the house number at the end of the text.

/**
 * Street types in folded form. The first block comes from smartGeocode.ts; the
 * rest are the first words most frequent in vie.parquet (2026-11-02 release,
 * excluding alternative names), which together cover about 99% of the 781,923 streets.
 */
export const STREET_TYPES: readonly string[] = [
  'via',
  'viale',
  'piazza',
  'piazzale',
  'piazzetta',
  'corso',
  'largo',
  'vicolo',
  'strada',
  'contrada',
  'traversa',
  'lungomare',
  'borgata',
  'localita',
  'vico',
  'cascina',
  'vocabolo',
  'podere',
  'frazione',
  'cortile',
  'regione',
  'salita',
  'corte',
  'borgo',
  'vicoletto',
  'rione',
  'villaggio',
  'contra',
  'nucleo',
  'galleria',
  'discesa',
  'stradello',
  'calle',
  'chiasso',
  'rampa',
]

const ABBREVIATIONS: Record<string, string> = {
  'v.le': 'viale',
  'p.zza': 'piazza',
  'p.le': 'piazzale',
  'c.so': 'corso',
  'l.go': 'largo',
  'v.': 'via',
  v: 'via',
}

/** Expands an abbreviated street type at the start of the text ("v.le marconi"). */
export function expandAbbreviations(s: string): string {
  // A bare "v" or "v." counts only with more text after it, so a half-typed word is left alone.
  const m = /^(v\.le|p\.zza|p\.le|c\.so|l\.go|v\.?)(?=\s+\S|$)/i.exec(s.trim())
  if (!m) return s.trim()
  const key = m[1].toLowerCase()
  if ((key === 'v' || key === 'v.') && m[0].length === s.trim().length) return s.trim()
  const full = ABBREVIATIONS[key]
  const out = m[1] === m[1].toUpperCase() ? full.toUpperCase() : full
  return out + s.trim().slice(m[0].length)
}

export interface ParsedNumber {
  street: string
  number?: number
  suffix?: string
  specificita?: string
  metrico?: string
}

const SUFFIX_WORD = /^(?:[a-z]|bis|ter|quater|quinquies|sexies)$/i
// Letters may be glued to the number or follow a slash; digits only follow a
// slash, since "10 1" and "101" are other numbers ("10/1" is 10 with suffix 1).
const NUMBER_TOKEN = /^(\d+)(?:\/?([a-z]+)|\/(\d+))?$/i
/** The words a red mark or a suffix is spelled with. */
const MARK_WORDS = ['rosso', 'bis', 'ter', 'quater', 'quinquies', 'sexies']

/** Two or more letters that begin a red mark or suffix word without ending it: "ro", "bi", "quat". */
function isUnfinishedMark(word: string): boolean {
  const lower = word.toLowerCase()
  return (
    lower.length >= 2 &&
    MARK_WORDS.some((mark) => mark.length > lower.length && mark.startsWith(lower))
  )
}

/**
 * Splits the house number off the end of the text. A number is taken only
 * from the trailing tokens, and only when some street text remains before it
 * ("via 4 novembre" has none); a lone "15" gives an empty street. What the
 * user has not finished typing after a number is left out, so an
 * autocomplete keeps its list: a trailing "/", the start of a red mark or
 * suffix word ("1 ro", "1 bi"), and "km" before its digits.
 */
export function parseNumber(s: string): ParsedNumber {
  const text = s
    .trim()
    .replace(/[,;]+$/, '')
    // "10 / 1" is "10/1"; a slash with nothing after it is not typed yet.
    .replace(/(\d)\s*\/\s*/g, '$1/')
    .replace(/(\d)\/$/, '$1')
  const tokens = text.split(/\s+/).filter(Boolean)
  const whole: ParsedNumber = { street: tokens.join(' ') }
  const n = tokens.length
  if (n === 0) return whole

  const last = tokens[n - 1]
  if (n > 1 && /^km\.?$/i.test(last)) return { street: tokens.slice(0, n - 1).join(' ') }
  if (n > 1 && isUnfinishedMark(last)) {
    // Only after a number: "via ro" is the start of a street name.
    const typed = parseNumber(tokens.slice(0, n - 1).join(' '))
    if (typed.number !== undefined) return typed
  }

  // Kilometre marks: "km 12" or "km12", with at least one street token before.
  const attachedKm = /^km\.?(\d+(?:[.,]\d+)?)$/i.exec(last)
  if (attachedKm && n > 1) {
    return { street: tokens.slice(0, n - 1).join(' '), metrico: attachedKm[1] }
  }
  if (n > 2 && /^km\.?$/i.test(tokens[n - 2]) && /^\d+(?:[.,]\d+)?$/.test(last)) {
    return { street: tokens.slice(0, n - 2).join(' '), metrico: last }
  }

  let end = n
  let specificita: string | undefined
  let suffix: string | undefined

  if (end > 1 && /^(?:r|rosso)$/i.test(tokens[end - 1]) && /^\d+/.test(tokens[end - 2])) {
    specificita = 'R'
    end--
  }
  // A separate suffix token ("12 A", "12 bis") needs a number token right before it.
  if (end > 1 && SUFFIX_WORD.test(tokens[end - 1]) && /^\d+$/.test(tokens[end - 2])) {
    suffix = tokens[end - 1].toUpperCase()
    end--
  }

  const m = NUMBER_TOKEN.exec(tokens[end - 1])
  if (!m) return whole
  // Glued letters that begin a mark word ("1ro", "1/bi") are not typed yet.
  const attached = m[2] && !isUnfinishedMark(m[2]) ? m[2].toUpperCase() : undefined
  if (m[3] !== undefined) {
    if (suffix) return whole
    suffix = m[3]
  } else if (attached) {
    // Letters glued to the number: "10r" is red, "12a" and "12bis" are suffixes.
    // A glued suffix may precede a red mark ("12a rosso"); it cannot repeat either one.
    if (suffix) return whole
    if (attached === 'R' || attached === 'ROSSO') {
      if (specificita) return whole
      specificita = 'R'
    } else if (SUFFIX_WORD.test(attached)) suffix = attached
    else return whole
  }

  const result: ParsedNumber = {
    street: tokens.slice(0, end - 1).join(' '),
    number: Number(m[1]),
  }
  if (suffix) result.suffix = suffix
  if (specificita) result.specificita = specificita
  return result
}
