// The `./addresses` entry point: streets and house numbers inside a comune
// whose code the caller knows. It must import nothing from the gazetteer, so
// a consumer that searches one comune does not load comuni search.

export { openAddresses } from './addresses.js'
export type {
  Address,
  Addresses,
  AddressesOptions,
  AddressSearchOptions,
  Bbox,
  LookupQuery,
  Street,
} from './addresses.js'
export type { MatchClass, Rank } from './rank.js'
