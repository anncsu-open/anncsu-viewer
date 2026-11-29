// The `.` entry point: the geocoder that reads free text, and the comuni and
// address searches it combines, each also available on its own entry.

export { createGeocoder } from './geocoder.js'
export type { Geocoder, GeocoderOptions, InComune, Suggestion, SuggestOptions } from './geocoder.js'
export * from './gazetteer-entry.js'
export * from './addresses-entry.js'
export * from './open.js'
export * from './maplibre-entry.js'
