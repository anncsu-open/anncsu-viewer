// The package is imported where a collection is opened, so the bundler puts
// it in a chunk of its own that loads with the first search, not the page.
import type { Geocoder } from '@anncsu-open/geocoder'
import type { Gazetteer } from '@anncsu-open/geocoder/gazetteer'
import type { Addresses } from '@anncsu-open/geocoder/addresses'

import { appConfig } from '@/config'

// An error whose message is Italian text meant for the user. The search shows
// it as it is; every other error gets a generic message.
export class UserFacingError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UserFacingError'
  }
}

// The national search reads free text with the geocoder, the streets and
// numbers of a chosen comune with the address index it was built on, and a
// comune's bbox with the gazetteer.
export interface NationalSearch {
  geocoder: Geocoder
  gazetteer: Gazetteer
  addresses: Addresses
}

export interface MunicipalAddresses {
  addresses: Addresses
  codiceIstat: string
}

// Read at call time so tests can switch the mode.
export function collectionUrls(): { gazetteer: string; addresses: string } {
  const base =
    import.meta.env.MODE === 'production'
      ? appConfig.dataBaseUrl
      : 'http://localhost:5173/data'
  return {
    gazetteer: `${base}/gazetteer/collection.json`,
    addresses: `${base}/indirizzi-index/collection.json`,
  }
}

// The promises are cached so every search shares one open. A rejected open
// clears its slot, so the next call tries again (a collection that 404s in dev
// can appear after the data is built).
let geocoderPromise: Promise<NationalSearch> | undefined
let municipalPromise: Promise<MunicipalAddresses> | undefined

export function getGeocoder(): Promise<NationalSearch> {
  if (!geocoderPromise) {
    const urls = collectionUrls()
    const promise = (async () => {
      const [{ createGeocoder }, { openGazetteer }, { openAddresses }] = await Promise.all([
        import('@anncsu-open/geocoder'),
        import('@anncsu-open/geocoder/gazetteer'),
        import('@anncsu-open/geocoder/addresses'),
      ])
      const [gazetteer, addresses] = await Promise.all([
        openGazetteer({ url: urls.gazetteer }),
        openAddresses({ url: urls.addresses }),
      ])
      return { geocoder: createGeocoder({ gazetteer, addresses }), gazetteer, addresses }
    })()
    geocoderPromise = promise
    promise.catch(() => {
      if (geocoderPromise === promise) geocoderPromise = undefined
    })
  }
  return geocoderPromise
}

export function getMunicipalAddresses(): Promise<MunicipalAddresses> {
  if (!municipalPromise) {
    const promise = (async () => {
      const { openAddresses } = await import('@anncsu-open/geocoder/addresses')
      const addresses = await openAddresses({ url: collectionUrls().addresses })
      const codes = await addresses.comuni()
      if (codes.length === 0) {
        throw new UserFacingError("L'indice degli indirizzi non contiene comuni")
      }
      if (codes.length > 1) {
        throw new UserFacingError(
          `L'indice degli indirizzi contiene ${codes.length} comuni: il viewer comunale ne richiede uno`,
        )
      }
      return { addresses, codiceIstat: codes[0] }
    })()
    municipalPromise = promise
    promise.catch(() => {
      if (municipalPromise === promise) municipalPromise = undefined
    })
  }
  return municipalPromise
}

export function resetGeocoderForTests(): void {
  geocoderPromise = undefined
  municipalPromise = undefined
}
