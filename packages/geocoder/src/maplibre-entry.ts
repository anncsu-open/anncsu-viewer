// The `./maplibre` entry point: a search box for a MapLibre map. It imports
// nothing at run time from the search code, only its types, and never
// imports `maplibre-gl`.

export { AddressSearchControl } from './maplibre.js'
export type {
  AddressSearchControlOptions,
  AddressSearchResult,
  AddressSearchStrings,
  MapLike,
} from './maplibre.js'
