import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import type { Address, Place, Rank, Street } from '@anncsu-open/geocoder'
import { useAppStore } from '@/store/app.store'

vi.mock('@/config', () => ({
  appConfig: {
    comuneName: 'del territorio nazionale',
    dataBaseUrl: 'http://localhost:5173',
    appMode: 'nazionale',
    isNazionale: true,
  },
}))

// The municipal branch of the component still imports DuckDB.
vi.mock('@/services/duckdb', () => ({
  executeQuery: vi.fn(),
}))

// A fake geocoder and a fake address index whose answers each test chooses.
const fakes = vi.hoisted(() => ({
  geocoder: { suggest: vi.fn() },
  gazetteer: { search: vi.fn(), get: vi.fn() },
  addresses: { suggest: vi.fn(), lookup: vi.fn(), streets: vi.fn(), comuni: vi.fn() },
}))

vi.mock('@/services/geocoder', () => ({
  getGeocoder: vi.fn(),
  UserFacingError: class UserFacingError extends Error {},
}))

import { getGeocoder } from '@/services/geocoder'
import SearchBar from '@/components/SearchBar.vue'

const { geocoder, gazetteer, addresses } = fakes
const mockedGetGeocoder = vi.mocked(getGeocoder)

const EXACT: Rank = { matchClass: 'exact' }
const FUZZY: Rank = { matchClass: 'fuzzy', similarity: 0.92 }

function place(name: string, featureId: string, over: Partial<Place> = {}): Place {
  return {
    type: 'place',
    featureId,
    name,
    label: name,
    parentName: 'RI',
    bbox: [12.6, 42.3, 12.7, 42.4],
    score: 1,
    rank: EXACT,
    ...over,
  }
}

function street(over: Partial<Street> = {}): Street {
  return {
    type: 'street',
    codiceIstat: '057072',
    comune: 'Vacone',
    streetId: 101,
    name: 'VIA SAN GIOVANNI',
    label: 'VIA SAN GIOVANNI',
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
    codiceIstat: '057072',
    comune: 'Vacone',
    streetId: 101,
    street: 'VIA SAN GIOVANNI',
    id: 1000 + (number ?? 0),
    number,
    suffix: null,
    specificita: null,
    metrico: null,
    outOfBounds: false,
    point: [12.641 + (number ?? 0) / 1000, 42.376],
    label: `VIA SAN GIOVANNI ${number}`,
    score: 1,
    rank: EXACT,
    ...over,
  }
}

// What geocoder.suggest returns for a street or address of a comune named in the text.
function inComune<T extends Street | Address>(result: T, comuneMatch: Rank = EXACT) {
  return { ...result, label: `${result.label}, ${result.comune}`, comuneMatch }
}

// A promise the test resolves when it wants the answer to arrive.
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

const input = (w: VueWrapper) => w.find('[data-testid="unified-search-input"]')
const fieldText = (w: VueWrapper) => (input(w).element as HTMLInputElement).value
// The text of each element, with the spaces between its parts made single.
const texts = (w: VueWrapper, testId: string) =>
  w.findAll(`[data-testid="${testId}"]`).map((e) => e.text().replace(/\s+/g, ' '))

async function type(w: VueWrapper, text: string) {
  await input(w).setValue(text)
  await flushPromises()
}

async function click(w: VueWrapper, testId: string, index = 0) {
  await w.findAll(`[data-testid="${testId}"]`)[index].trigger('click')
  await flushPromises()
}

describe('SearchBar (nazionale mode) on the geocoder', () => {
  let pinia: ReturnType<typeof createPinia>
  let wrapper: VueWrapper

  beforeEach(async () => {
    pinia = createPinia()
    setActivePinia(pinia)
    vi.clearAllMocks()
    mockedGetGeocoder.mockResolvedValue({
      geocoder: fakes.geocoder,
      gazetteer: fakes.gazetteer,
      addresses: fakes.addresses,
    } as unknown as Awaited<ReturnType<typeof getGeocoder>>)
    gazetteer.get.mockResolvedValue(undefined)
    geocoder.suggest.mockResolvedValue([])
    addresses.suggest.mockResolvedValue([])
    addresses.lookup.mockResolvedValue([])
    wrapper = mount(SearchBar, { global: { plugins: [pinia] } })
    await flushPromises()
  })

  async function chooseVacone() {
    geocoder.suggest.mockResolvedValueOnce([place('Vacone', '057072')])
    await type(wrapper, 'Vacone')
    await click(wrapper, 'comune-suggestion')
  }

  it('renders the unified search input', () => {
    expect(input(wrapper).exists()).toBe(true)
  })

  it('opens the collections when the field gets the focus', async () => {
    expect(mockedGetGeocoder).not.toHaveBeenCalled()
    await input(wrapper).trigger('focus')
    expect(mockedGetGeocoder).toHaveBeenCalledTimes(1)
  })

  describe('typing without a comune', () => {
    it('shows "caricamento..." while the first answer is on its way', async () => {
      const first = deferred<Place[]>()
      geocoder.suggest.mockReturnValueOnce(first.promise)
      await type(wrapper, 'Vac')
      expect(wrapper.find('[data-testid="search-loading"]').text()).toBe('caricamento...')

      first.resolve([place('Vacone', '057072')])
      await flushPromises()
      expect(wrapper.find('[data-testid="search-loading"]').exists()).toBe(false)
      expect(texts(wrapper, 'comune-suggestion')).toEqual(['Vacone'])

      // With rows on screen the next answer replaces them without the line.
      geocoder.suggest.mockReturnValueOnce(new Promise(() => {}))
      await type(wrapper, 'Vaco')
      expect(wrapper.find('[data-testid="search-loading"]').exists()).toBe(false)
      expect(texts(wrapper, 'comune-suggestion')).toEqual(['Vacone'])
    })

    it('calls geocoder.suggest with the text and a signal once per input, aborting the previous call', async () => {
      geocoder.suggest.mockReturnValue(new Promise(() => {}))
      await type(wrapper, 'Va')
      await type(wrapper, 'Vac')

      expect(geocoder.suggest).toHaveBeenCalledTimes(2)
      const [[firstText, first], [secondText, second]] = geocoder.suggest.mock.calls
      expect(firstText).toBe('Va')
      expect(secondText).toBe('Vac')
      expect(first.signal).toBeInstanceOf(AbortSignal)
      expect(first.signal.aborted).toBe(true)
      expect(second.signal.aborted).toBe(false)
      expect(addresses.suggest).not.toHaveBeenCalled()
    })

    it('keeps the newer list when an older answer arrives last', async () => {
      const older = deferred<Place[]>()
      geocoder.suggest
        .mockReturnValueOnce(older.promise)
        .mockResolvedValueOnce([place('Vacone', '057072')])
      await type(wrapper, 'Va')
      await type(wrapper, 'Vac')
      older.resolve([place('Varese', '012133')])
      await flushPromises()

      expect(texts(wrapper, 'comune-suggestion')).toEqual(['Vacone'])
    })

    it('shows a Place as a comune suggestion', async () => {
      geocoder.suggest.mockResolvedValueOnce([
        place('Vacone', '057072'),
        place('Vaccarizzo Albanese', '078150'),
      ])
      await type(wrapper, 'Vac')

      expect(texts(wrapper, 'comune-suggestion')).toEqual(['Vacone', 'Vaccarizzo Albanese'])
    })

    it('choosing a Place sets the chip and clears the field', async () => {
      await chooseVacone()

      expect(wrapper.find('[data-testid="comune-chip"]').text()).toContain('Vacone')
      expect(fieldText(wrapper)).toBe('')
      expect(texts(wrapper, 'comune-suggestion')).toEqual([])
    })

    it('shows the search error as a line in the dropdown', async () => {
      mockedGetGeocoder.mockRejectedValueOnce(new Error('404'))
      await type(wrapper, 'Vac')

      expect(wrapper.find('[data-testid="search-error"]').text()).toBe(
        'Ricerca non disponibile: dati non raggiungibili',
      )
    })
  })

  describe('inside a comune', () => {
    it('calls addresses.suggest with the code and the text, and shows a street by its label', async () => {
      await chooseVacone()
      addresses.suggest.mockResolvedValueOnce([street({ label: 'VIA SAN GIOVANNI (1–22)' })])
      await type(wrapper, 'san gio')

      expect(addresses.suggest).toHaveBeenCalledWith('057072', 'san gio', {
        signal: expect.any(AbortSignal),
      })
      expect(geocoder.suggest).toHaveBeenCalledTimes(1)
      expect(texts(wrapper, 'address-suggestion')).toEqual(['VIA SAN GIOVANNI (1–22)'])
    })

    it('choosing a street fills the field with its name and a space, fits the map and lists its numbers once per label', async () => {
      await chooseVacone()
      addresses.suggest.mockResolvedValueOnce([street({ label: 'VIA SAN GIOVANNI (1–22)' })])
      await type(wrapper, 'san gio')
      addresses.lookup.mockResolvedValueOnce([
        address(1),
        address(1, { id: 2001 }),
        address(2),
        address(3, { suffix: 'A', label: 'VIA SAN GIOVANNI 3/A' }),
      ])
      await click(wrapper, 'address-suggestion')

      const store = useAppStore(pinia)
      expect(fieldText(wrapper)).toBe('VIA SAN GIOVANNI ')
      expect(store.selectedBbox).toEqual([12.64, 42.37, 12.65, 42.38])
      expect(addresses.lookup).toHaveBeenCalledWith(
        { codiceIstat: '057072', streetId: 101 },
        { signal: expect.any(AbortSignal) },
      )
      expect(texts(wrapper, 'address-suggestion')).toEqual([
        'VIA SAN GIOVANNI 1',
        'VIA SAN GIOVANNI 2',
        'VIA SAN GIOVANNI 3/A',
      ])
    })

    it('lists at most 50 numbers of a chosen street and counts the others', async () => {
      await chooseVacone()
      addresses.suggest.mockResolvedValueOnce([street()])
      await type(wrapper, 'san gio')
      addresses.lookup.mockResolvedValueOnce(Array.from({ length: 60 }, (_, i) => address(i + 1)))
      await click(wrapper, 'address-suggestion')

      const listed = texts(wrapper, 'address-suggestion')
      expect(listed).toHaveLength(50)
      expect(listed.at(-1)).toBe('VIA SAN GIOVANNI 50')
      expect(wrapper.find('[data-testid="more-numbers"]').text()).toBe('... e altri 10 risultati')
    })

    it('typing a number after the street calls addresses.suggest with the whole field', async () => {
      await chooseVacone()
      addresses.suggest.mockResolvedValueOnce([street()])
      await type(wrapper, 'san gio')
      addresses.lookup.mockResolvedValueOnce([address(1), address(2)])
      await click(wrapper, 'address-suggestion')

      addresses.suggest.mockResolvedValueOnce([address(1), address(10)])
      await type(wrapper, 'VIA SAN GIOVANNI 1')

      expect(addresses.suggest).toHaveBeenLastCalledWith('057072', 'VIA SAN GIOVANNI 1', {
        signal: expect.any(AbortSignal),
      })
      expect(texts(wrapper, 'address-suggestion')).toEqual([
        'VIA SAN GIOVANNI 1',
        'VIA SAN GIOVANNI 10',
      ])
    })

    it('choosing an Address fills the field with its label and highlights its point', async () => {
      await chooseVacone()
      addresses.suggest.mockResolvedValueOnce([address(1), address(10)])
      await type(wrapper, 'san giovanni 1')
      await click(wrapper, 'address-suggestion', 1)

      const store = useAppStore(pinia)
      expect(fieldText(wrapper)).toBe('VIA SAN GIOVANNI 10')
      expect(store.selectedCoordinates).toEqual(address(10).point)
      expect(texts(wrapper, 'address-suggestion')).toEqual([])
    })
  })

  describe('combined search', () => {
    it('a combined Address sets the chip to its comune and highlights the point', async () => {
      geocoder.suggest.mockResolvedValueOnce([inComune(address(1))])
      await type(wrapper, 'Vacone, via san giovanni 1')

      expect(texts(wrapper, 'address-suggestion')).toEqual(['VIA SAN GIOVANNI 1, Vacone'])
      await click(wrapper, 'address-suggestion')

      const store = useAppStore(pinia)
      expect(wrapper.find('[data-testid="comune-chip"]').text()).toContain('Vacone')
      expect(fieldText(wrapper)).toBe('VIA SAN GIOVANNI 1')
      expect(store.selectedCoordinates).toEqual(address(1).point)
    })

    it('previews the numbers of a combined street with "e altri N" from its numbers', async () => {
      geocoder.suggest.mockResolvedValueOnce([
        inComune(street({ numbers: 40 })),
        inComune(street({ streetId: 102, name: 'VIA SAN ROCCO', label: 'VIA SAN ROCCO' })),
      ])
      addresses.lookup.mockResolvedValue([
        address(1),
        address(2),
        address(3),
        address(4),
        address(5),
      ])
      await type(wrapper, 'Vacone, via san')

      const combined = wrapper.find('[data-testid="combined-suggestion"]')
      expect(combined.text()).toContain('Vacone')
      expect(combined.text()).toContain('VIA SAN GIOVANNI')
      expect(addresses.lookup).toHaveBeenCalledWith(
        { codiceIstat: '057072', streetId: 101 },
        { signal: expect.any(AbortSignal) },
      )
      expect(texts(wrapper, 'address-preview')).toEqual([
        'VIA SAN GIOVANNI 1',
        'VIA SAN GIOVANNI 2',
        'VIA SAN GIOVANNI 3',
      ])
      expect(wrapper.find('[data-testid="more-results"]').text()).toBe('... e altri 37 risultati')
      expect(texts(wrapper, 'address-suggestion')).toEqual(['VIA SAN ROCCO, Vacone'])
    })

    it('leaves out the "e altri N" line when the preview shows every number', async () => {
      geocoder.suggest.mockResolvedValueOnce([inComune(street({ numbers: 2 }))])
      addresses.lookup.mockResolvedValueOnce([address(1), address(2)])
      await type(wrapper, 'Vacone, via san giovanni')

      expect(texts(wrapper, 'address-preview')).toHaveLength(2)
      expect(wrapper.find('[data-testid="more-results"]').exists()).toBe(false)
    })

    it('keeps the streets found when the preview cannot be read', async () => {
      geocoder.suggest.mockResolvedValueOnce([
        inComune(street()),
        inComune(street({ streetId: 102, name: 'VIA SAN ROCCO', label: 'VIA SAN ROCCO' })),
      ])
      addresses.lookup.mockRejectedValueOnce(new Error('404'))
      await type(wrapper, 'Vacone, via san')

      expect(wrapper.find('[data-testid="combined-suggestion"]').text()).toContain('VIA SAN GIOVANNI')
      expect(texts(wrapper, 'address-preview')).toEqual([])
      expect(wrapper.find('[data-testid="more-results"]').exists()).toBe(false)
      expect(texts(wrapper, 'address-suggestion')).toEqual(['VIA SAN ROCCO, Vacone'])
      expect(wrapper.find('[data-testid="search-error"]').exists()).toBe(false)
    })

    it('a combined address drops the rows of the national search', async () => {
      geocoder.suggest.mockResolvedValueOnce([inComune(address(1)), inComune(address(10))])
      await type(wrapper, 'Vacone, via san giovanni 1')
      await click(wrapper, 'address-suggestion')
      await input(wrapper).trigger('focus')

      expect(texts(wrapper, 'address-suggestion')).toEqual([])
    })

    it('a combined street drops the rows of the national search before its numbers arrive', async () => {
      geocoder.suggest.mockResolvedValueOnce([
        inComune(street()),
        inComune(street({ streetId: 102, name: 'VIA SAN ROCCO', label: 'VIA SAN ROCCO' })),
      ])
      addresses.lookup.mockResolvedValueOnce([address(1)])
      await type(wrapper, 'Vacone, via san')
      const numbers = deferred<Address[]>()
      addresses.lookup.mockReturnValueOnce(numbers.promise)
      await click(wrapper, 'combined-suggestion')

      expect(wrapper.find('[data-testid="combined-suggestion"]').exists()).toBe(false)
      expect(texts(wrapper, 'address-suggestion')).toEqual([])
      numbers.resolve([address(1), address(2)])
      await flushPromises()
      expect(texts(wrapper, 'address-suggestion')).toEqual(['VIA SAN GIOVANNI 1', 'VIA SAN GIOVANNI 2'])
    })

    it('choosing the combined street sets the chip and lists the street numbers', async () => {
      geocoder.suggest.mockResolvedValueOnce([inComune(street())])
      addresses.lookup.mockResolvedValue([address(1), address(2)])
      await type(wrapper, 'Vacone, via san giovanni')
      await click(wrapper, 'combined-suggestion')

      const store = useAppStore(pinia)
      expect(wrapper.find('[data-testid="comune-chip"]').text()).toContain('Vacone')
      expect(fieldText(wrapper)).toBe('VIA SAN GIOVANNI ')
      expect(store.selectedBbox).toEqual([12.64, 42.37, 12.65, 42.38])
      expect(texts(wrapper, 'address-suggestion')).toEqual([
        'VIA SAN GIOVANNI 1',
        'VIA SAN GIOVANNI 2',
      ])
    })
  })

  describe('feedback while the answers are on their way', () => {
    it('empties the street rows and shows the loading line while the numbers load', async () => {
      await chooseVacone()
      addresses.suggest.mockResolvedValueOnce([street()])
      await type(wrapper, 'san gio')
      expect(texts(wrapper, 'address-suggestion')).toEqual(['VIA SAN GIOVANNI'])
      const numbers = deferred<Address[]>()
      addresses.lookup.mockReturnValueOnce(numbers.promise)
      await click(wrapper, 'address-suggestion')

      expect(texts(wrapper, 'address-suggestion')).toEqual([])
      expect(wrapper.find('[data-testid="search-loading"]').exists()).toBe(true)
      numbers.resolve([address(1), address(2)])
      await flushPromises()
      expect(wrapper.find('[data-testid="search-loading"]').exists()).toBe(false)
      expect(texts(wrapper, 'address-suggestion')).toEqual(['VIA SAN GIOVANNI 1', 'VIA SAN GIOVANNI 2'])
    })

    it('shows the combined block before the preview numbers arrive, then fills them in', async () => {
      geocoder.suggest.mockResolvedValueOnce([
        inComune(street({ numbers: 40 })),
        inComune(street({ streetId: 102, name: 'VIA SAN ROCCO', label: 'VIA SAN ROCCO' })),
      ])
      const numbers = deferred<Address[]>()
      addresses.lookup.mockReturnValueOnce(numbers.promise)
      await type(wrapper, 'Vacone, via san')

      const combined = wrapper.find('[data-testid="combined-suggestion"]')
      expect(combined.text()).toContain('Vacone')
      expect(combined.text()).toContain('VIA SAN GIOVANNI')
      expect(texts(wrapper, 'address-preview')).toEqual([])
      expect(texts(wrapper, 'address-suggestion')).toEqual(['VIA SAN ROCCO, Vacone'])
      expect(wrapper.find('[data-testid="search-loading"]').exists()).toBe(false)

      numbers.resolve([address(1), address(2)])
      await flushPromises()
      expect(texts(wrapper, 'address-preview')).toEqual(['VIA SAN GIOVANNI 1', 'VIA SAN GIOVANNI 2'])
    })

    it('does not write the preview numbers of a superseded search', async () => {
      geocoder.suggest.mockResolvedValueOnce([inComune(street({ numbers: 40 }))])
      const numbers = deferred<Address[]>()
      addresses.lookup.mockReturnValueOnce(numbers.promise)
      await type(wrapper, 'Vacone, via san')
      expect(wrapper.find('[data-testid="combined-suggestion"]').exists()).toBe(true)

      geocoder.suggest.mockResolvedValueOnce([inComune(street({ streetId: 102, name: 'VIA SAN ROCCO', label: 'VIA SAN ROCCO', numbers: 40 }))])
      const newer = deferred<Address[]>()
      addresses.lookup.mockReturnValueOnce(newer.promise)
      await type(wrapper, 'Vacone, via san r')
      numbers.resolve([address(1)])
      await flushPromises()

      expect(wrapper.find('[data-testid="combined-suggestion"]').text()).toContain('VIA SAN ROCCO')
      expect(texts(wrapper, 'address-preview')).toEqual([])
      newer.resolve([address(7, { label: 'VIA SAN ROCCO 7' })])
      await flushPromises()
      expect(texts(wrapper, 'address-preview')).toEqual(['VIA SAN ROCCO 7'])
    })
  })

  describe('order of the numbers of a street', () => {
    it('lists plain numbers before suffixed ones, suffixes by value, black before red', async () => {
      await chooseVacone()
      addresses.suggest.mockResolvedValueOnce([street()])
      await type(wrapper, 'san gio')
      const at = (n: number, suffix: string | null, red = false) =>
        address(n, {
          id: Math.floor(Math.random() * 1e9),
          suffix,
          specificita: red ? 'R' : null,
          label: `VIA SAN GIOVANNI ${n}${suffix ? `/${suffix}` : ''}${red ? ' rosso' : ''}`,
        })
      addresses.lookup.mockResolvedValueOnce([
        at(10, null),
        at(2, 'B'),
        at(2, 'A'),
        at(2, null, true),
        at(2, null),
        at(1, null),
      ])
      await click(wrapper, 'address-suggestion')

      expect(texts(wrapper, 'address-suggestion')).toEqual([
        'VIA SAN GIOVANNI 1',
        'VIA SAN GIOVANNI 2',
        'VIA SAN GIOVANNI 2 rosso',
        'VIA SAN GIOVANNI 2/A',
        'VIA SAN GIOVANNI 2/B',
        'VIA SAN GIOVANNI 10',
      ])
    })
  })

  describe('choosing a comune moves the map', () => {
    it('fits the map to the bbox of a chosen Place', async () => {
      await chooseVacone()

      expect(useAppStore(pinia).selectedBbox).toEqual([12.6, 42.3, 12.7, 42.4])
    })
  })

  describe('notes on a result', () => {
    it('shows "Forse cercavi" before a corrected comune, street or address', async () => {
      geocoder.suggest.mockResolvedValueOnce([place('Vacone', '057072', { rank: FUZZY })])
      await type(wrapper, 'vacnoe')
      expect(texts(wrapper, 'comune-suggestion')).toEqual(['Forse cercavi Vacone'])

      geocoder.suggest.mockResolvedValueOnce([inComune(address(1), FUZZY)])
      await type(wrapper, 'vacnoe, via san giovanni 1')
      expect(texts(wrapper, 'address-suggestion')).toEqual([
        'Forse cercavi VIA SAN GIOVANNI 1, Vacone',
      ])

      geocoder.suggest.mockResolvedValueOnce([place('Vacone', '057072')])
      await type(wrapper, 'Vacone')
      await click(wrapper, 'comune-suggestion')
      addresses.suggest.mockResolvedValueOnce([
        street({ rank: FUZZY }),
        street({ streetId: 102, name: 'VIA ROMA', label: 'VIA ROMA' }),
      ])
      await type(wrapper, 'vai san giovanni')
      expect(texts(wrapper, 'address-suggestion')).toEqual([
        'Forse cercavi VIA SAN GIOVANNI',
        'VIA ROMA',
      ])
    })

    it('shows the out-of-bounds note after the label of such an address', async () => {
      await chooseVacone()
      addresses.suggest.mockResolvedValueOnce([address(5, { outOfBounds: true }), address(6)])
      await type(wrapper, 'san giovanni 5')

      expect(texts(wrapper, 'address-suggestion')).toEqual([
        'VIA SAN GIOVANNI 5 posizione fuori dal comune',
        'VIA SAN GIOVANNI 6',
      ])
    })
  })

  // Review Focus 5: a label with a homonym range or "Forse cercavi" is never
  // written back into the field as the next query.
  describe('what the field receives', () => {
    it('takes the name of a street whose label has a range', async () => {
      await chooseVacone()
      addresses.suggest.mockResolvedValueOnce([
        street({ label: 'VIA SAN GIOVANNI (1–22)', rank: FUZZY }),
      ])
      await type(wrapper, 'vai san giovanni')
      await click(wrapper, 'address-suggestion')

      expect(fieldText(wrapper)).toBe('VIA SAN GIOVANNI ')
      addresses.suggest.mockResolvedValueOnce([])
      await type(wrapper, `${fieldText(wrapper)}1`)
      expect(addresses.suggest).toHaveBeenLastCalledWith(
        '057072',
        'VIA SAN GIOVANNI 1',
        expect.anything(),
      )
    })

    it('takes the street and number of an address whose label has a range or a correction', async () => {
      await chooseVacone()
      addresses.suggest.mockResolvedValueOnce([
        address(1, { label: 'VIA SAN GIOVANNI 1 (1–22)', rank: FUZZY }),
        address(10, {
          suffix: 'A',
          specificita: 'R',
          label: 'VIA SAN GIOVANNI 10/A rosso (1–22, #2)',
        }),
        address(null, {
          street: 'VIA SALARIA',
          metrico: '8346',
          label: 'VIA SALARIA km 8346 (#2)',
        }),
      ])
      await type(wrapper, 'vai san giovanni 1')

      await click(wrapper, 'address-suggestion', 0)
      expect(fieldText(wrapper)).toBe('VIA SAN GIOVANNI 1')

      await input(wrapper).trigger('focus')
      await click(wrapper, 'address-suggestion', 1)
      expect(fieldText(wrapper)).toBe('VIA SAN GIOVANNI 10/A rosso')

      await input(wrapper).trigger('focus')
      await click(wrapper, 'address-suggestion', 2)
      expect(fieldText(wrapper)).toBe('VIA SALARIA km 8346')
    })

    it('takes the address alone from a combined result with a corrected comune', async () => {
      geocoder.suggest.mockResolvedValueOnce([
        {
          ...address(1, { comune: 'Castro', codiceIstat: '075019' }),
          label: 'VIA SAN GIOVANNI 1 (1–22), Castro (LE)',
          comuneMatch: FUZZY,
        },
      ])
      await type(wrapper, 'Catsro, via san giovanni 1')
      await click(wrapper, 'address-suggestion')

      expect(fieldText(wrapper)).toBe('VIA SAN GIOVANNI 1')
      expect(wrapper.find('[data-testid="comune-chip"]').text()).toContain('Castro')
    })
  })

  // Review Focus 2: a selection followed by more typing keeps the chip, the
  // field and the list consistent.
  describe('clearing', () => {
    async function chooseStreet() {
      addresses.suggest.mockResolvedValueOnce([street()])
      await type(wrapper, 'san gio')
      addresses.lookup.mockResolvedValueOnce([address(1), address(2)])
      await click(wrapper, 'address-suggestion')
    }

    it('removing the chip resets the comune, the field, the list and the map selection', async () => {
      await chooseVacone()
      await chooseStreet()
      await click(wrapper, 'comune-chip-close')

      const store = useAppStore(pinia)
      expect(wrapper.find('[data-testid="comune-chip"]').exists()).toBe(false)
      expect(fieldText(wrapper)).toBe('')
      expect(texts(wrapper, 'address-suggestion')).toEqual([])
      expect(store.selectedBbox).toBeNull()
      expect(store.selectedCoordinates).toBeNull()
      expect(store.resetView).toBe(true)

      geocoder.suggest.mockResolvedValueOnce([place('Roma', '058091')])
      await type(wrapper, 'Roma')
      expect(geocoder.suggest).toHaveBeenLastCalledWith('Roma', { signal: expect.any(AbortSignal) })
      expect(texts(wrapper, 'comune-suggestion')).toEqual(['Roma'])
    })

    it('clearing the field keeps the chip and resets the street, the list and the map selection', async () => {
      await chooseVacone()
      await chooseStreet()
      await click(wrapper, 'clear-search')

      const store = useAppStore(pinia)
      expect(wrapper.find('[data-testid="comune-chip"]').text()).toContain('Vacone')
      expect(fieldText(wrapper)).toBe('')
      expect(texts(wrapper, 'address-suggestion')).toEqual([])
      expect(store.selectedBbox).toEqual([12.6, 42.3, 12.7, 42.4])
      expect(store.selectedCoordinates).toBeNull()
      expect(store.resetView).toBe(false)

      // The street chosen before is forgotten: its name is a query like any other.
      await type(wrapper, 'VIA SAN GIOVANNI ')
      expect(addresses.lookup).toHaveBeenCalledTimes(1)
      expect(addresses.suggest).toHaveBeenLastCalledWith(
        '057072',
        'VIA SAN GIOVANNI ',
        expect.anything(),
      )
    })

    it('clearing the field after an address removes the highlight and fits the map to the comune', async () => {
      await chooseVacone()
      addresses.suggest.mockResolvedValueOnce([address(1)])
      await type(wrapper, 'san giovanni 1')
      await click(wrapper, 'address-suggestion')
      await click(wrapper, 'clear-search')

      const store = useAppStore(pinia)
      expect(store.selectedCoordinates).toBeNull()
      expect(store.selectedBbox).toEqual([12.6, 42.3, 12.7, 42.4])
      expect(store.resetView).toBe(false)
      expect(fieldText(wrapper)).toBe('')
    })

    it('clearing the field fits the map to a comune taken from a combined result', async () => {
      gazetteer.get.mockResolvedValue(place('Vacone', '057072', { bbox: [12.61, 42.31, 12.69, 42.39] }))
      geocoder.suggest.mockResolvedValueOnce([inComune(address(1))])
      await type(wrapper, 'Vacone, via san giovanni 1')
      await click(wrapper, 'address-suggestion')
      await click(wrapper, 'clear-search')

      const store = useAppStore(pinia)
      expect(gazetteer.get).toHaveBeenCalledWith('057072')
      expect(store.selectedBbox).toEqual([12.61, 42.31, 12.69, 42.39])
      expect(store.resetView).toBe(false)
    })

    it('clearing the field resets to Italy when the comune bbox is not known', async () => {
      geocoder.suggest.mockResolvedValueOnce([inComune(address(1))])
      await type(wrapper, 'Vacone, via san giovanni 1')
      await click(wrapper, 'address-suggestion')
      await click(wrapper, 'clear-search')

      const store = useAppStore(pinia)
      expect(store.selectedBbox).toBeNull()
      expect(store.resetView).toBe(true)
    })

    it('a list that arrives after clearing the field does not come back', async () => {
      await chooseVacone()
      const late = deferred<Street[]>()
      addresses.suggest.mockReturnValueOnce(late.promise)
      await type(wrapper, 'san gio')
      await click(wrapper, 'clear-search')
      late.resolve([street()])
      await flushPromises()

      expect(texts(wrapper, 'address-suggestion')).toEqual([])
    })

    it('numbers that arrive after the chip is removed do not come back', async () => {
      await chooseVacone()
      addresses.suggest.mockResolvedValueOnce([street()])
      await type(wrapper, 'san gio')
      const late = deferred<Address[]>()
      addresses.lookup.mockReturnValueOnce(late.promise)
      await click(wrapper, 'address-suggestion')
      await click(wrapper, 'comune-chip-close')
      late.resolve([address(1)])
      await flushPromises()

      expect(texts(wrapper, 'address-suggestion')).toEqual([])
      expect(fieldText(wrapper)).toBe('')
    })
  })
})
