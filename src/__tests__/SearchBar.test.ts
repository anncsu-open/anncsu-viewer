import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import type { Address, Rank, Street } from '@anncsu-open/geocoder'
import { useAppStore } from '@/store/app.store'

// Mock config to comunale mode
vi.mock('@/config', () => ({
  appConfig: {
    comuneName: 'del Comune di Test',
    dataBaseUrl: 'http://localhost:5173',
    appMode: 'comunale',
    isNazionale: false,
  },
}))

// The search no longer reads addresses through DuckDB; a call would be a bug.
vi.mock('@/services/duckdb', () => ({
  executeQuery: vi.fn(),
}))

// A fake address index whose answers each test chooses.
const fakes = vi.hoisted(() => ({
  addresses: { suggest: vi.fn(), lookup: vi.fn(), streets: vi.fn(), comuni: vi.fn() },
}))

vi.mock('@/services/geocoder', () => ({
  getMunicipalAddresses: vi.fn(),
  getGeocoder: vi.fn(),
  UserFacingError: class UserFacingError extends Error {},
}))

import { executeQuery } from '@/services/duckdb'
import { getMunicipalAddresses, getGeocoder, UserFacingError } from '@/services/geocoder'
import SearchBar from '@/components/SearchBar.vue'

const { addresses } = fakes
const mockedGetMunicipal = vi.mocked(getMunicipalAddresses)

const CODE = '057072'
const EXACT: Rank = { matchClass: 'exact' }
const FUZZY: Rank = { matchClass: 'fuzzy', similarity: 0.92 }

function street(over: Partial<Street> = {}): Street {
  return {
    type: 'street',
    codiceIstat: CODE,
    comune: 'Vacone',
    streetId: 101,
    name: 'VIA ROMA',
    label: 'VIA ROMA',
    numbers: 40,
    numberMin: 1,
    numberMax: 40,
    bbox: [12.64, 42.37, 12.65, 42.38],
    score: 1,
    rank: EXACT,
    ...over,
  }
}

function address(number: number | null, over: Partial<Address> = {}): Address {
  return {
    type: 'address',
    codiceIstat: CODE,
    comune: 'Vacone',
    streetId: 101,
    street: 'VIA ROMA',
    id: 1000 + (number ?? 0),
    number,
    suffix: null,
    specificita: null,
    metrico: null,
    outOfBounds: false,
    point: [12.641 + (number ?? 0) / 1000, 42.376],
    label: `VIA ROMA ${number}`,
    score: 1,
    rank: EXACT,
    ...over,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

const input = (w: VueWrapper) => w.find('[data-testid="address-input"]')
const fieldText = (w: VueWrapper) => (input(w).element as HTMLInputElement).value
const texts = (w: VueWrapper, testId: string) =>
  w.findAll(`[data-testid="${testId}"]`).map((e) => e.text().replace(/\s+/g, ' '))
const clearButton = (w: VueWrapper) => w.find('button[title="Cancella ricerca"]')

async function type(w: VueWrapper, text: string) {
  await input(w).setValue(text)
  await flushPromises()
}

async function click(w: VueWrapper, testId: string, index = 0) {
  await w.findAll(`[data-testid="${testId}"]`)[index].trigger('click')
  await flushPromises()
}

describe('SearchBar (comunale mode) on the geocoder', () => {
  let pinia: ReturnType<typeof createPinia>
  let wrapper: VueWrapper

  beforeEach(async () => {
    pinia = createPinia()
    setActivePinia(pinia)
    vi.clearAllMocks()
    mockedGetMunicipal.mockResolvedValue({
      addresses: fakes.addresses,
      codiceIstat: CODE,
    } as unknown as Awaited<ReturnType<typeof getMunicipalAddresses>>)
    addresses.suggest.mockResolvedValue([])
    addresses.lookup.mockResolvedValue([])
    wrapper = mount(SearchBar, { global: { plugins: [pinia] } })
    await flushPromises()
  })

  it('renders the search input with its label and placeholder', () => {
    expect(wrapper.find('label').text()).toContain('Cerca indirizzo')
    expect(input(wrapper).attributes('placeholder')).toContain('VIA ROMA 15')
  })

  it('shows no list and no clear button before anything is typed', () => {
    expect(wrapper.find('[data-testid="address-suggestion"]').exists()).toBe(false)
    expect(clearButton(wrapper).exists()).toBe(false)
  })

  it('never reads addresses through DuckDB or fetch for the search', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    addresses.suggest.mockResolvedValue([street()])
    await type(wrapper, 'roma')

    expect(vi.mocked(executeQuery)).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })

  it('never opens the national collections', async () => {
    await type(wrapper, 'roma')
    expect(vi.mocked(getGeocoder)).not.toHaveBeenCalled()
  })

  describe('the map layer query', () => {
    it('is set once at mount from the configured data URL', () => {
      const store = useAppStore()
      expect(store.query).toContain("read_parquet('http://localhost:5173/data/anncsu-indirizzi.parquet')")
      expect(store.query).not.toContain('WHERE')
      expect(store.query).not.toContain('UPPER(ODONIMO)')
    })

    it('is not changed by typing, choosing a street or an address, or clearing', async () => {
      const store = useAppStore()
      const initial = store.query
      addresses.suggest.mockResolvedValue([street(), address(15)])
      await type(wrapper, "O'Brien'; DROP TABLE x --")
      expect(store.query).toBe(initial)

      addresses.lookup.mockResolvedValue([address(1), address(2)])
      await click(wrapper, 'address-suggestion', 0)
      expect(store.query).toBe(initial)

      await click(wrapper, 'address-suggestion', 0)
      expect(store.query).toBe(initial)

      await clearButton(wrapper).trigger('click')
      expect(store.query).toBe(initial)
    })

    it('is set even when the address index cannot be opened', async () => {
      mockedGetMunicipal.mockRejectedValue(new UserFacingError('no index'))
      const w = mount(SearchBar, { global: { plugins: [pinia] } })
      await flushPromises()
      expect(useAppStore().query).toContain('anncsu-indirizzi.parquet')
      w.unmount()
    })
  })

  describe('typing', () => {
    it('opens the index on focus', async () => {
      expect(mockedGetMunicipal).not.toHaveBeenCalled()
      await input(wrapper).trigger('focus')
      expect(mockedGetMunicipal).toHaveBeenCalledTimes(1)
    })

    it('calls addresses.suggest with the comune code, the text and a signal, aborting the previous call', async () => {
      addresses.suggest.mockReturnValue(new Promise(() => {}))
      await type(wrapper, 'ro')
      await type(wrapper, 'rom')

      expect(addresses.suggest).toHaveBeenCalledTimes(2)
      const [[code1, text1, opts1], [code2, text2, opts2]] = addresses.suggest.mock.calls
      expect([code1, text1]).toEqual([CODE, 'ro'])
      expect([code2, text2]).toEqual([CODE, 'rom'])
      expect(opts1.signal.aborted).toBe(true)
      expect(opts2.signal.aborted).toBe(false)
    })

    it('lists the streets and addresses found with the package labels', async () => {
      addresses.suggest.mockResolvedValue([
        street({ label: 'VIA ROMA (1–22)', name: 'VIA ROMA' }),
        address(15),
      ])
      await type(wrapper, 'roma')
      expect(texts(wrapper, 'address-suggestion')).toEqual(['VIA ROMA (1–22)', 'VIA ROMA 15'])
    })

    it('keeps the newer list when an older answer arrives last', async () => {
      const older = deferred<Street[]>()
      addresses.suggest
        .mockReturnValueOnce(older.promise)
        .mockResolvedValueOnce([street({ label: 'VIA NUOVA', name: 'VIA NUOVA' })])
      await type(wrapper, 'v')
      await type(wrapper, 'vi')
      older.resolve([street({ label: 'VIA VECCHIA', name: 'VIA VECCHIA' })])
      await flushPromises()
      expect(texts(wrapper, 'address-suggestion')).toEqual(['VIA NUOVA'])
    })

    it('shows "caricamento..." while the first answer is on its way', async () => {
      const first = deferred<Street[]>()
      addresses.suggest.mockReturnValueOnce(first.promise)
      await type(wrapper, 'rom')
      expect(wrapper.find('[data-testid="search-loading"]').text()).toBe('caricamento...')
      first.resolve([street()])
      await flushPromises()
      expect(wrapper.find('[data-testid="search-loading"]').exists()).toBe(false)
    })

    it('shows "Forse cercavi" before a corrected result and the out-of-bounds note after an address', async () => {
      addresses.suggest.mockResolvedValue([
        street({ rank: FUZZY }),
        address(7, { outOfBounds: true }),
      ])
      await type(wrapper, 'rma')
      expect(texts(wrapper, 'address-suggestion')).toEqual([
        'Forse cercavi VIA ROMA',
        'VIA ROMA 7 posizione fuori dal comune',
      ])
    })

    it('searches nothing for blank text', async () => {
      await type(wrapper, '   ')
      expect(addresses.suggest).not.toHaveBeenCalled()
    })
  })

  describe('choosing a street', () => {
    beforeEach(async () => {
      addresses.suggest.mockResolvedValue([street({ label: 'VIA ROMA (1–22)' })])
      await type(wrapper, 'roma')
    })

    it('fills the field with the name and a space, never the label, and fits the street', async () => {
      const store = useAppStore()
      await click(wrapper, 'address-suggestion')
      expect(fieldText(wrapper)).toBe('VIA ROMA ')
      expect(store.selectedBbox).toEqual([12.64, 42.37, 12.65, 42.38])
      expect(store.selectedCoordinates).toBeNull()
    })

    it('lists the numbers of the street with lookup', async () => {
      addresses.lookup.mockResolvedValue([address(1), address(2), address(2), address(3)])
      await click(wrapper, 'address-suggestion')
      expect(addresses.lookup).toHaveBeenCalledWith(
        { codiceIstat: CODE, streetId: 101 },
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      )
      expect(texts(wrapper, 'address-suggestion')).toEqual([
        'VIA ROMA 1',
        'VIA ROMA 2',
        'VIA ROMA 3',
      ])
    })

    it('empties the street rows and shows the loading line while the numbers load', async () => {
      let resolve!: (v: unknown[]) => void
      addresses.lookup.mockReturnValueOnce(new Promise((r) => (resolve = r)))
      await click(wrapper, 'address-suggestion')
      expect(texts(wrapper, 'address-suggestion')).toEqual([])
      expect(wrapper.find('[data-testid="search-loading"]').exists()).toBe(true)
      resolve([address(1)])
      await flushPromises()
      expect(texts(wrapper, 'address-suggestion')).toEqual(['VIA ROMA 1'])
    })

    it('lists at most 50 numbers and counts the others', async () => {
      addresses.lookup.mockResolvedValue(Array.from({ length: 60 }, (_, i) => address(i + 1)))
      await click(wrapper, 'address-suggestion')
      expect(texts(wrapper, 'address-suggestion')).toHaveLength(50)
      expect(wrapper.find('[data-testid="more-numbers"]').text()).toContain('e altri 10 risultati')
    })

    it('searches again with suggest when a number is typed after the street', async () => {
      await click(wrapper, 'address-suggestion')
      addresses.suggest.mockClear()
      addresses.suggest.mockResolvedValue([address(15)])
      await type(wrapper, 'VIA ROMA 15')
      expect(addresses.suggest).toHaveBeenCalledWith(CODE, 'VIA ROMA 15', expect.anything())
      expect(texts(wrapper, 'address-suggestion')).toEqual(['VIA ROMA 15'])
    })

    it('forgets the street once the field is cleared', async () => {
      await click(wrapper, 'address-suggestion')
      await clearButton(wrapper).trigger('click')
      addresses.lookup.mockClear()
      await type(wrapper, 'VIA ROMA ')
      expect(addresses.lookup).not.toHaveBeenCalled()
      expect(addresses.suggest).toHaveBeenLastCalledWith(CODE, 'VIA ROMA ', expect.anything())
    })
  })

  describe('choosing an address', () => {
    beforeEach(async () => {
      addresses.suggest.mockResolvedValue([address(15, { suffix: 'A' })])
      await type(wrapper, 'roma 15')
    })

    it('sets selectedCoordinates and leaves the bbox alone', async () => {
      const store = useAppStore()
      await click(wrapper, 'address-suggestion')
      expect(store.selectedCoordinates).toEqual([12.656, 42.376])
      expect(store.selectedBbox).toBeNull()
    })

    it('writes street and number into the field and closes the list', async () => {
      await click(wrapper, 'address-suggestion')
      expect(fieldText(wrapper)).toBe('VIA ROMA 15/A')
      expect(wrapper.find('[data-testid="address-suggestion"]').exists()).toBe(false)
    })
  })

  describe('clearing', () => {
    it('empties the field, drops the highlight and the bbox, and resets the view', async () => {
      const store = useAppStore()
      addresses.suggest.mockResolvedValue([address(15)])
      await type(wrapper, 'roma 15')
      await click(wrapper, 'address-suggestion')
      expect(store.selectedCoordinates).not.toBeNull()

      await clearButton(wrapper).trigger('click')
      expect(fieldText(wrapper)).toBe('')
      expect(store.selectedCoordinates).toBeNull()
      expect(store.selectedBbox).toBeNull()
      expect(store.resetView).toBe(true)
      expect(clearButton(wrapper).exists()).toBe(false)
    })

    it('cancels the search in flight', async () => {
      addresses.suggest.mockReturnValue(new Promise(() => {}))
      await type(wrapper, 'rom')
      const { signal } = addresses.suggest.mock.calls[0][2]
      await clearButton(wrapper).trigger('click')
      expect(signal.aborted).toBe(true)
    })
  })

  describe('when the address index cannot be used', () => {
    it('shows the message of a user-facing error in the search panel', async () => {
      mockedGetMunicipal.mockRejectedValue(
        new UserFacingError("L'indice degli indirizzi contiene 2 comuni: il viewer comunale ne richiede uno"),
      )
      await type(wrapper, 'roma')
      expect(wrapper.find('[data-testid="search-error"]').text()).toContain('contiene 2 comuni')
      expect(addresses.suggest).not.toHaveBeenCalled()
    })

    it('shows a generic message for any other error', async () => {
      mockedGetMunicipal.mockRejectedValue(new Error('404'))
      await type(wrapper, 'roma')
      expect(wrapper.find('[data-testid="search-error"]').text()).toBe(
        'Ricerca non disponibile: dati non raggiungibili',
      )
    })
  })
})
