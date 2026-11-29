import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const openGazetteer = vi.fn()
const openAddresses = vi.fn()
const createGeocoder = vi.fn()
// The entries of the package, in the order they were first imported.
const loaded = vi.hoisted(() => [] as string[])

vi.mock('@anncsu-open/geocoder', () => {
  loaded.push('geocoder')
  return { createGeocoder: (...args: unknown[]) => createGeocoder(...args) }
})
vi.mock('@anncsu-open/geocoder/gazetteer', () => {
  loaded.push('gazetteer')
  return { openGazetteer: (...args: unknown[]) => openGazetteer(...args) }
})
vi.mock('@anncsu-open/geocoder/addresses', () => {
  loaded.push('addresses')
  return { openAddresses: (...args: unknown[]) => openAddresses(...args) }
})

import {
  collectionUrls,
  getGeocoder,
  getMunicipalAddresses,
  resetGeocoderForTests,
  UserFacingError,
} from '@/services/geocoder'
import { appConfig } from '@/config'

function fakeAddresses(codes: string[]) {
  return { comuni: vi.fn().mockResolvedValue(codes) }
}

describe('geocoder service', () => {
  beforeEach(() => {
    resetGeocoderForTests()
    openGazetteer.mockReset()
    openAddresses.mockReset()
    createGeocoder.mockReset()
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  // First in the file: once imported, a module stays loaded for the tests after it.
  it('imports the package only when the first search opens it', async () => {
    expect(loaded).toEqual([])
    openGazetteer.mockResolvedValue({})
    openAddresses.mockResolvedValue({})
    createGeocoder.mockReturnValue({})

    await getGeocoder()

    expect(loaded.sort()).toEqual(['addresses', 'gazetteer', 'geocoder'])
  })

  describe('collectionUrls', () => {
    it('uses the configured data URL in production', () => {
      vi.stubEnv('MODE', 'production')
      expect(collectionUrls()).toEqual({
        gazetteer: `${appConfig.dataBaseUrl}/gazetteer/collection.json`,
        addresses: `${appConfig.dataBaseUrl}/indirizzi-index/collection.json`,
      })
    })

    it('uses the local data server in development', () => {
      vi.stubEnv('MODE', 'development')
      expect(collectionUrls()).toEqual({
        gazetteer: 'http://localhost:5173/data/gazetteer/collection.json',
        addresses: 'http://localhost:5173/data/indirizzi-index/collection.json',
      })
    })
  })

  describe('getGeocoder', () => {
    it('opens each collection once and caches the geocoder with its addresses', async () => {
      const gazetteer = { id: 'g' }
      const addresses = { id: 'a' }
      const geocoder = { suggest: vi.fn() }
      openGazetteer.mockResolvedValue(gazetteer)
      openAddresses.mockResolvedValue(addresses)
      createGeocoder.mockReturnValue(geocoder)

      const first = await getGeocoder()
      const second = await getGeocoder()

      expect(first.geocoder).toBe(geocoder)
      expect(first.gazetteer).toBe(gazetteer)
      expect(first.addresses).toBe(addresses)
      expect(second).toBe(first)
      expect(openGazetteer).toHaveBeenCalledTimes(1)
      expect(openAddresses).toHaveBeenCalledTimes(1)
      expect(openGazetteer).toHaveBeenCalledWith({ url: collectionUrls().gazetteer })
      expect(openAddresses).toHaveBeenCalledWith({ url: collectionUrls().addresses })
      expect(createGeocoder).toHaveBeenCalledWith({ gazetteer, addresses })
    })

    it('shares one open between concurrent callers', async () => {
      openGazetteer.mockResolvedValue({})
      openAddresses.mockResolvedValue({})
      createGeocoder.mockReturnValue({})
      await Promise.all([getGeocoder(), getGeocoder()])
      expect(openGazetteer).toHaveBeenCalledTimes(1)
    })

    it('does not cache a rejected open', async () => {
      openGazetteer
        .mockRejectedValueOnce(new Error('404'))
        .mockResolvedValue({})
      openAddresses.mockResolvedValue({})
      createGeocoder.mockReturnValue({ ok: true })

      await expect(getGeocoder()).rejects.toThrow('404')
      await expect(getGeocoder()).resolves.toEqual({
        geocoder: { ok: true },
        gazetteer: {},
        addresses: {},
      })
      expect(openGazetteer).toHaveBeenCalledTimes(2)
    })
  })

  describe('getMunicipalAddresses', () => {
    it('returns the addresses and the single codice ISTAT', async () => {
      const addresses = fakeAddresses(['057072'])
      openAddresses.mockResolvedValue(addresses)

      const result = await getMunicipalAddresses()

      expect(result).toEqual({ addresses, codiceIstat: '057072' })
      expect(openAddresses).toHaveBeenCalledWith({ url: collectionUrls().addresses })
      expect(openGazetteer).not.toHaveBeenCalled()
    })

    it('opens the index once across calls', async () => {
      openAddresses.mockResolvedValue(fakeAddresses(['057072']))
      await getMunicipalAddresses()
      await getMunicipalAddresses()
      expect(openAddresses).toHaveBeenCalledTimes(1)
    })

    it('rejects when the index holds no comune', async () => {
      openAddresses.mockResolvedValue(fakeAddresses([]))
      await expect(getMunicipalAddresses()).rejects.toThrow(
        "L'indice degli indirizzi non contiene comuni",
      )
      await expect(getMunicipalAddresses()).rejects.toBeInstanceOf(UserFacingError)
    })

    it('rejects naming the count when the index holds several comuni', async () => {
      openAddresses.mockResolvedValue(fakeAddresses(['057072', '058091']))
      await expect(getMunicipalAddresses()).rejects.toThrow(
        "L'indice degli indirizzi contiene 2 comuni: il viewer comunale ne richiede uno",
      )
      await expect(getMunicipalAddresses()).rejects.toBeInstanceOf(UserFacingError)
    })

    it('does not cache a rejected open', async () => {
      openAddresses
        .mockRejectedValueOnce(new Error('404'))
        .mockResolvedValue(fakeAddresses(['057072']))

      await expect(getMunicipalAddresses()).rejects.toThrow('404')
      await expect(getMunicipalAddresses()).resolves.toMatchObject({ codiceIstat: '057072' })
      expect(openAddresses).toHaveBeenCalledTimes(2)
    })
  })
})
