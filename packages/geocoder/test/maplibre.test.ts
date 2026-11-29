// @vitest-environment happy-dom
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AddressSearchControl,
  openFromCollection,
  type Address,
  type AddressSearchResult,
  type CollectionSearch,
  type MapLike,
  type Place,
  type Street,
} from '../src/index'
import { fileFetch } from './helpers/fileFetch'

const STRINGS = {
  label: 'Cerca un indirizzo',
  placeholder: 'Via, numero, comune',
  noResults: 'Nessun risultato',
  error: 'Ricerca non riuscita',
}

const rank = { matchClass: 'prefix' } as never

const street = (label: string): Street => ({
  type: 'street',
  codiceIstat: '057072',
  comune: 'Vacone',
  streetId: 1,
  name: label,
  label,
  numbers: 3,
  numberMin: 1,
  numberMax: 3,
  bbox: [12.1, 42.1, 12.2, 42.2],
  score: 1,
  rank,
})

const address = (label: string, point: [number, number]): Address => ({
  type: 'address',
  codiceIstat: '057072',
  comune: 'Vacone',
  streetId: 1,
  street: 'VIA SAN GIOVANNI',
  id: 7,
  number: 1,
  suffix: null,
  specificita: null,
  metrico: null,
  outOfBounds: false,
  point,
  label,
  score: 1,
  rank,
})

const place: Place = {
  type: 'place',
  featureId: '057072',
  name: 'Vacone',
  label: 'Vacone (RI)',
  parentName: 'Rieti',
  bbox: [12.5, 42.3, 12.6, 42.4],
  score: 1,
  rank,
}

interface Call {
  method: string
  args: unknown[]
}

/** A map that records what the control does to it. */
function fakeMap(styleLoaded = true) {
  const calls: Call[] = []
  const sources = new Map<string, { setData: (data: object) => void }>()
  const layers = new Set<string>()
  const once: Record<string, Array<() => void>> = {}
  const state = { styleLoaded }
  const record = (method: string, ...args: unknown[]) => calls.push({ method, args })
  const map: MapLike = {
    addSource(id, source) {
      record('addSource', id, source)
      sources.set(id, { setData: (data) => record('setData', id, data) })
    },
    getSource: (id) => sources.get(id),
    addLayer(layer) {
      record('addLayer', layer)
      layers.add((layer as { id: string }).id)
    },
    getLayer: (id) => (layers.has(id) ? {} : undefined),
    removeLayer(id) {
      record('removeLayer', id)
      layers.delete(id)
    },
    removeSource(id) {
      record('removeSource', id)
      sources.delete(id)
    },
    fitBounds: (...args) => record('fitBounds', ...args),
    flyTo: (...args) => record('flyTo', ...args),
    isStyleLoaded: () => state.styleLoaded,
    once(event, handler) {
      record('once', event)
      ;(once[event] ??= []).push(handler)
    },
  }
  const count = (method: string) => calls.filter((call) => call.method === method)
  return { map, calls, count, once, state }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** An address search whose answers the test controls. */
function fakeAddresses(
  suggest: (text: string, signal?: AbortSignal) => Promise<(Street | Address)[]>,
) {
  const spy = vi.fn((_code: string, text: string, options?: { signal?: AbortSignal }) =>
    suggest(text, options?.signal),
  )
  const search = {
    kind: 'addresses',
    codiceIstat: '057072',
    addresses: { suggest: spy },
  } as unknown as CollectionSearch
  return { search, spy }
}

const controls: AddressSearchControl[] = []

function mount(search: CollectionSearch, map = fakeMap(), options: object = {}) {
  const control = new AddressSearchControl({ search, strings: STRINGS, debounceMs: 0, ...options })
  controls.push(control)
  const element = control.onAdd(map.map)
  document.body.append(element)
  const input = element.querySelector('input') as HTMLInputElement
  const listbox = element.querySelector('[role="listbox"]') as HTMLElement
  const status = element.querySelector('[role="status"]') as HTMLElement
  const options_ = () => [...element.querySelectorAll('[role="option"]')] as HTMLElement[]
  const type = (text: string) => {
    input.focus()
    input.value = text
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }
  const key = (name: string, target: EventTarget = input) =>
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }),
    )
  return { control, element, input, listbox, status, options: options_, type, key, map }
}

afterEach(() => {
  for (const control of controls.splice(0)) control.onRemove()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

const labels = (options: HTMLElement[]) => options.map((option) => option.textContent)

describe('AddressSearchControl markup', () => {
  it('is a combobox tied to its listbox', () => {
    const { input, listbox } = mount(fakeAddresses(async () => []).search)
    expect(input.getAttribute('role')).toBe('combobox')
    expect(input.getAttribute('aria-expanded')).toBe('false')
    expect(input.getAttribute('aria-controls')).toBe(listbox.id)
    expect(listbox.id).not.toBe('')
    expect(input.getAttribute('aria-label')).toBe(STRINGS.label)
    expect(input.getAttribute('placeholder')).toBe(STRINGS.placeholder)
  })

  it('injects its style once, under its own class', () => {
    mount(fakeAddresses(async () => []).search)
    mount(fakeAddresses(async () => []).search)
    const styles = document.querySelectorAll('#anncsu-address-search-style')
    expect(styles).toHaveLength(1)
    const rules = (styles[0].textContent ?? '').split('}').filter((rule) => rule.trim())
    for (const rule of rules) expect(rule.trim().startsWith('.anncsu-address-search')).toBe(true)
  })
})

describe('AddressSearchControl searching', () => {
  it('shows one option per result and expands the combobox', async () => {
    const { search, spy } = fakeAddresses(async () => [
      street('VIA ROMA'),
      street('VIA SAN GIOVANNI'),
    ])
    const { type, options, input } = mount(search)
    type('via')
    await vi.waitFor(() => expect(options()).toHaveLength(2))
    expect(labels(options())).toEqual(['VIA ROMA', 'VIA SAN GIOVANNI'])
    expect(input.getAttribute('aria-expanded')).toBe('true')
    expect(spy).toHaveBeenCalledWith('057072', 'via', expect.objectContaining({ limit: 8 }))
  })

  it('calls the search of each kind', async () => {
    const suggest = vi.fn(async () => [])
    const searchOf = vi.fn(async () => [])
    const geocoder = {
      kind: 'geocoder',
      geocoder: { suggest },
      gazetteer: { search: searchOf },
      addresses: {},
    } as unknown as CollectionSearch
    const first = mount(geocoder)
    first.type('vacone, via')
    await vi.waitFor(() => expect(suggest).toHaveBeenCalledWith('vacone, via', expect.anything()))

    const gazetteer = {
      kind: 'gazetteer',
      gazetteer: { search: searchOf },
    } as unknown as CollectionSearch
    const second = mount(gazetteer)
    second.type('vac')
    await vi.waitFor(() => expect(searchOf).toHaveBeenCalledWith('vac', expect.anything()))
  })

  it('moves through the options with the arrow keys, selects with Enter and closes with Escape', async () => {
    const results = [street('VIA ROMA'), street('VIA SAN GIOVANNI')]
    const { search } = fakeAddresses(async () => results)
    const { type, key, input, options, map } = mount(search)
    const selected: AddressSearchResult[] = []
    const { control } = { control: controls[controls.length - 1] }
    control.on('select', (result) => selected.push(result))
    type('via')
    await vi.waitFor(() => expect(options()).toHaveLength(2))

    key('ArrowDown')
    key('ArrowDown')
    key('ArrowUp')
    expect(input.getAttribute('aria-activedescendant')).toBe(options()[0].id)
    expect(options()[0].getAttribute('aria-selected')).toBe('true')
    key('Enter')
    expect(selected).toEqual([results[0]])
    expect(map.count('fitBounds')).toHaveLength(1)

    expect(input.getAttribute('aria-expanded')).toBe('false')
    type('via')
    await vi.waitFor(() => expect(input.getAttribute('aria-expanded')).toBe('true'))
    key('Escape')
    expect(input.getAttribute('aria-expanded')).toBe('false')
  })

  it('selects an option on click, and a pointerdown alone selects nothing', async () => {
    const results = [street('VIA ROMA'), street('VIA SAN GIOVANNI')]
    const { search } = fakeAddresses(async () => results)
    const { type, options, input } = mount(search)
    const selected: AddressSearchResult[] = []
    controls[controls.length - 1].on('select', (result) => selected.push(result))
    type('via')
    await vi.waitFor(() => expect(options()).toHaveLength(2))
    // The input keeps its focus: pointerdown and mousedown are cancelled.
    for (const name of ['pointerdown', 'mousedown']) {
      const event = new Event(name, { bubbles: true, cancelable: true })
      options()[1].dispatchEvent(event)
      expect(event.defaultPrevented).toBe(true)
    }
    expect(selected).toEqual([])
    expect(input.getAttribute('aria-expanded')).toBe('true')
    options()[1].dispatchEvent(new Event('click', { bubbles: true }))
    expect(selected).toEqual([results[1]])
    expect(input.getAttribute('aria-expanded')).toBe('false')
  })

  it('drops aria-activedescendant when a new list arrives', async () => {
    const answers = [[street('VIA ROMA'), street('VIA SAN GIOVANNI')], [street('VIA SANTA MARIA')]]
    const { search } = fakeAddresses(async () => answers.shift()!)
    const { type, key, options, input } = mount(search)
    input.focus()
    type('via')
    await vi.waitFor(() => expect(options()).toHaveLength(2))
    key('ArrowDown')
    expect(input.getAttribute('aria-activedescendant')).not.toBeNull()
    type('via s')
    await vi.waitFor(() => expect(options()).toHaveLength(1))
    expect(input.hasAttribute('aria-activedescendant')).toBe(false)
    key('Enter')
    expect(input.getAttribute('aria-expanded')).toBe('true')
  })

  it('does not open the list for results that arrive after the input lost focus', async () => {
    const pending = deferred<(Street | Address)[]>()
    const { search } = fakeAddresses(() => pending.promise)
    const { type, input, options } = mount(search)
    input.focus()
    type('via')
    await new Promise((resolve) => setTimeout(resolve, 5))
    input.blur()
    pending.resolve([street('VIA ROMA')])
    await vi.waitFor(() => expect(options()).toHaveLength(1))
    expect(input.getAttribute('aria-expanded')).toBe('false')
  })

  it('opens a closed list on ArrowUp, as ArrowDown does', async () => {
    const { search } = fakeAddresses(async () => [street('VIA ROMA'), street('VIA SAN GIOVANNI')])
    const { type, key, input, options } = mount(search)
    input.focus()
    type('via')
    await vi.waitFor(() => expect(options()).toHaveLength(2))
    key('Escape')
    expect(input.getAttribute('aria-expanded')).toBe('false')
    key('ArrowUp')
    expect(input.getAttribute('aria-expanded')).toBe('true')
  })

  it('shows only the answer of the newest search and aborts the older one', async () => {
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const first = deferred<(Street | Address)[]>()
      const second = deferred<(Street | Address)[]>()
      const signals: AbortSignal[] = []
      const pending = [first, second]
      const { search } = fakeAddresses((_text, signal) => {
        signals.push(signal!)
        return pending[signals.length - 1].promise
      })
      const { type, options } = mount(search)
      type('via s')
      await vi.waitFor(() => expect(signals).toHaveLength(1))
      type('via sa')
      await vi.waitFor(() => expect(signals).toHaveLength(2))
      expect(signals[0].aborted).toBe(true)
      expect(signals[1].aborted).toBe(false)

      second.resolve([street('VIA SAN GIOVANNI')])
      await vi.waitFor(() => expect(labels(options())).toEqual(['VIA SAN GIOVANNI']))
      first.resolve([street('VIA SANTA MARIA')])
      // The older search failing the way an aborted one does must stay silent too.
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(labels(options())).toEqual(['VIA SAN GIOVANNI'])
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('stays silent when the aborted search rejects', async () => {
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const { search } = fakeAddresses((text, signal) =>
        text === 'via s'
          ? new Promise((_resolve, reject) =>
              signal!.addEventListener('abort', () =>
                reject(new DOMException('aborted', 'AbortError')),
              ),
            )
          : Promise.resolve([street('VIA SAN GIOVANNI')]),
      )
      const { type, options, status } = mount(search)
      type('via s')
      await new Promise((resolve) => setTimeout(resolve, 5))
      type('via sa')
      await vi.waitFor(() => expect(options()).toHaveLength(1))
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(status.textContent).toBe('')
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('shows the error of a rejected search in the status element', async () => {
    const { search } = fakeAddresses(async () => {
      throw new Error('boom')
    })
    const { type, status } = mount(search)
    type('via')
    await vi.waitFor(() => expect(status.textContent).toBe(STRINGS.error))
    expect(status.getAttribute('aria-live')).toBe('polite')
  })

  it('shows the no-results text for an empty answer', async () => {
    const { search } = fakeAddresses(async () => [])
    const { type, status, input } = mount(search)
    type('zzz')
    await vi.waitFor(() => expect(status.textContent).toBe(STRINGS.noResults))
    expect(input.getAttribute('aria-expanded')).toBe('false')
  })

  it('waits for the debounce delay before searching', async () => {
    vi.useFakeTimers()
    try {
      const { search, spy } = fakeAddresses(async () => [])
      const { type } = mount(search, fakeMap(), { debounceMs: 120 })
      type('v')
      type('vi')
      vi.advanceTimersByTime(119)
      expect(spy).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(spy).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('AddressSearchControl and the debounce', () => {
  it('aborts the running search when the next one starts, not when the next key is typed', () => {
    vi.useFakeTimers()
    try {
      const signals: AbortSignal[] = []
      const { search } = fakeAddresses((_text, signal) => {
        signals.push(signal!)
        return new Promise(() => {})
      })
      const { type } = mount(search, fakeMap(), { debounceMs: 120 })
      type('via s')
      vi.advanceTimersByTime(120)
      expect(signals).toHaveLength(1)

      type('via sa')
      vi.advanceTimersByTime(119)
      // The second search is still pending: the first one's shared reads stay alive.
      expect(signals).toHaveLength(1)
      expect(signals[0].aborted).toBe(false)

      vi.advanceTimersByTime(1)
      expect(signals).toHaveLength(2)
      expect(signals[0].aborted).toBe(true)
      expect(signals[1].aborted).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('drops the answer of older text that arrives during the debounce', async () => {
    vi.useFakeTimers()
    try {
      const first = deferred<(Street | Address)[]>()
      const { search } = fakeAddresses(() => first.promise)
      const { type, options } = mount(search, fakeMap(), { debounceMs: 120 })
      type('via s')
      vi.advanceTimersByTime(120)
      type('via sa')
      first.resolve([street('VIA SANTA MARIA')])
      await vi.advanceTimersByTimeAsync(50)
      expect(options()).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('still aborts at once when the input is emptied', () => {
    vi.useFakeTimers()
    try {
      const signals: AbortSignal[] = []
      const { search } = fakeAddresses((_text, signal) => {
        signals.push(signal!)
        return new Promise(() => {})
      })
      const { type } = mount(search, fakeMap(), { debounceMs: 120 })
      type('via s')
      vi.advanceTimersByTime(120)
      type('')
      expect(signals[0].aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('AddressSearchControl selecting', () => {
  async function pick(
    result: Street | Address | Place,
    search?: CollectionSearch,
    map = fakeMap(),
  ) {
    const made = search ?? fakeAddresses(async () => [result as Street | Address]).search
    const ui = mount(made, map)
    ui.type('via')
    await vi.waitFor(() => expect(ui.options()).toHaveLength(1))
    return ui
  }

  it('draws an address as a point and flies to it', async () => {
    const first = address('VIA SAN GIOVANNI 1, Vacone', [12.5, 42.3])
    const second = address('VIA SAN GIOVANNI 2, Vacone', [12.6, 42.4])
    const answers = [[first], [second]]
    const { search } = fakeAddresses(async () => answers.shift()!)
    const map = fakeMap()
    const { type, key, options } = mount(search, map)
    const selected: AddressSearchResult[] = []
    controls[controls.length - 1].on('select', (result) => selected.push(result))

    type('via san giovanni 1')
    await vi.waitFor(() => expect(options()).toHaveLength(1))
    key('ArrowDown')
    key('Enter')
    expect(map.count('addSource')).toHaveLength(1)
    expect(map.count('addSource')[0].args[0]).toBe('anncsu-address-point')
    expect(map.count('addLayer')).toHaveLength(1)
    expect(map.count('addLayer')[0].args[0]).toMatchObject({
      id: 'anncsu-address-point',
      source: 'anncsu-address-point',
      type: 'circle',
    })
    expect(map.count('flyTo')[0].args[0]).toEqual({ center: [12.5, 42.3], zoom: 17 })
    expect(selected).toEqual([first])

    type('via san giovanni 2')
    await vi.waitFor(() => expect(labels(options())).toEqual([second.label]))
    key('ArrowDown')
    key('Enter')
    expect(map.count('addSource')).toHaveLength(1)
    expect(map.count('setData')).toHaveLength(1)
    expect(map.count('flyTo')[1].args[0]).toEqual({ center: [12.6, 42.4], zoom: 17 })
  })

  it('uses the address zoom option', async () => {
    const map = fakeMap()
    const ui = mount(
      fakeAddresses(async () => [address('VIA ROMA 1, Vacone', [12.5, 42.3])]).search,
      map,
      { addressZoom: 15 },
    )
    ui.type('via')
    await vi.waitFor(() => expect(ui.options()).toHaveLength(1))
    ui.key('ArrowDown')
    ui.key('Enter')
    expect(map.count('flyTo')[0].args[0]).toEqual({ center: [12.5, 42.3], zoom: 15 })
  })

  it('fits the map to a street', async () => {
    const found = street('VIA ROMA')
    const map = fakeMap()
    const ui = await pick(found, undefined, map)
    ui.key('ArrowDown')
    ui.key('Enter')
    expect(map.count('fitBounds')[0].args).toEqual([found.bbox, { padding: 40 }])
    expect(map.count('addSource')).toHaveLength(0)
  })

  it('fits the map to a place and keeps the focus for the street', async () => {
    const suggest = vi.fn(async () => [place])
    const search = {
      kind: 'geocoder',
      geocoder: { suggest },
      gazetteer: {},
      addresses: {},
    } as unknown as CollectionSearch
    const map = fakeMap()
    const ui = mount(search, map)
    ui.input.focus()
    ui.type('vac')
    await vi.waitFor(() => expect(ui.options()).toHaveLength(1))
    ui.key('ArrowDown')
    ui.key('Enter')
    expect(map.count('fitBounds')[0].args).toEqual([place.bbox, { padding: 40 }])
    expect(ui.input.value).toBe('Vacone, ')
    expect(document.activeElement).toBe(ui.input)
  })

  it('puts the label of a place in the input when there is no address search', async () => {
    const search = {
      kind: 'gazetteer',
      gazetteer: { search: vi.fn(async () => [place]) },
    } as unknown as CollectionSearch
    const ui = mount(search)
    ui.type('vac')
    await vi.waitFor(() => expect(ui.options()).toHaveLength(1))
    ui.key('ArrowDown')
    ui.key('Enter')
    expect(ui.input.value).toBe('Vacone (RI)')
  })

  it('adds the point on idle when tiles still load after the first load', async () => {
    const map = fakeMap(false)
    const ui = mount(
      fakeAddresses(async () => [address('VIA ROMA 1, Vacone', [12.5, 42.3])]).search,
      map,
    )
    ui.type('via')
    await vi.waitFor(() => expect(ui.options()).toHaveLength(1))
    ui.key('ArrowDown')
    ui.key('Enter')
    expect(map.once.idle).toHaveLength(1)
    // `load` has fired already and the style still reports loading.
    map.once.load[0]()
    expect(map.count('addSource')).toHaveLength(0)
    map.state.styleLoaded = true
    map.once.idle.at(-1)!()
    expect(map.count('addSource')).toHaveLength(1)
    expect(map.count('addLayer')).toHaveLength(1)
    // The handlers left over from that round do nothing.
    for (const handler of [...map.once.load, ...map.once.styledata, ...map.once.idle]) handler()
    expect(map.count('addSource')).toHaveLength(1)
    expect(map.count('setData')).toHaveLength(0)
  })

  it('arms on the second map when the control is added there while a point is pending', async () => {
    const first = fakeMap(false)
    const second = fakeMap(false)
    const ui = mount(
      fakeAddresses(async () => [address('VIA ROMA 1, Vacone', [12.5, 42.3])]).search,
      first,
    )
    ui.type('via')
    await vi.waitFor(() => expect(ui.options()).toHaveLength(1))
    ui.key('ArrowDown')
    ui.key('Enter')
    expect(first.once.idle).toHaveLength(1)
    ui.control.onRemove()
    ui.control.onAdd(second.map)
    second.state.styleLoaded = true
    first.once.idle[0]()
    expect(second.count('addSource')).toHaveLength(0)
    expect(first.count('addSource')).toHaveLength(0)
  })

  it('adds the point only once the style has loaded', async () => {
    const map = fakeMap(false)
    const ui = mount(
      fakeAddresses(async () => [address('VIA ROMA 1, Vacone', [12.5, 42.3])]).search,
      map,
    )
    ui.type('via')
    await vi.waitFor(() => expect(ui.options()).toHaveLength(1))
    ui.key('ArrowDown')
    ui.key('Enter')
    expect(map.count('addSource')).toHaveLength(0)
    expect(map.count('addLayer')).toHaveLength(0)
    expect(map.once.load).toHaveLength(1)

    map.state.styleLoaded = true
    map.once.load[0]()
    expect(map.count('addSource')).toHaveLength(1)
    expect(map.count('addLayer')).toHaveLength(1)
  })

  it('removes the point and emits clear when the input is emptied', async () => {
    const map = fakeMap()
    const ui = mount(
      fakeAddresses(async () => [address('VIA ROMA 1, Vacone', [12.5, 42.3])]).search,
      map,
    )
    const cleared = vi.fn()
    ui.control.on('clear', cleared)
    ui.type('via')
    await vi.waitFor(() => expect(ui.options()).toHaveLength(1))
    ui.key('ArrowDown')
    ui.key('Enter')
    ui.type('')
    expect(map.count('removeLayer')).toHaveLength(1)
    expect(map.count('removeSource')).toHaveLength(1)
    expect(cleared).toHaveBeenCalledTimes(1)
    expect(ui.input.getAttribute('aria-expanded')).toBe('false')
  })

  it('clear() empties the input, removes the point and emits clear', async () => {
    const map = fakeMap()
    const ui = mount(
      fakeAddresses(async () => [address('VIA ROMA 1, Vacone', [12.5, 42.3])]).search,
      map,
    )
    const cleared = vi.fn()
    const off = ui.control.on('clear', cleared)
    ui.type('via')
    await vi.waitFor(() => expect(ui.options()).toHaveLength(1))
    ui.key('ArrowDown')
    ui.key('Enter')
    ui.control.clear()
    expect(ui.input.value).toBe('')
    expect(map.count('removeSource')).toHaveLength(1)
    expect(cleared).toHaveBeenCalledTimes(1)
    off()
    ui.control.clear()
    expect(cleared).toHaveBeenCalledTimes(1)
  })
})

describe('AddressSearchControl onRemove', () => {
  it('removes the layer, the source, the element and the document listeners', async () => {
    const add = vi.spyOn(document, 'addEventListener')
    const remove = vi.spyOn(document, 'removeEventListener')
    const map = fakeMap()
    const ui = mount(
      fakeAddresses(async () => [address('VIA ROMA 1, Vacone', [12.5, 42.3])]).search,
      map,
    )
    ui.type('via')
    await vi.waitFor(() => expect(ui.options()).toHaveLength(1))
    ui.key('ArrowDown')
    ui.key('Enter')

    const added = add.mock.calls.filter(([type]) => type === 'keydown' || type === 'pointerdown')
    expect(added.length).toBeGreaterThan(0)
    ui.control.onRemove()
    expect(map.count('removeLayer')).toHaveLength(1)
    expect(map.count('removeSource')).toHaveLength(1)
    expect(ui.element.isConnected).toBe(false)
    for (const [type, handler] of added) {
      expect(remove.mock.calls.some(([t, h]) => t === type && h === handler)).toBe(true)
    }
    // A later keydown reaches nothing.
    expect(() =>
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })),
    ).not.toThrow()
  })
})

describe('AddressSearchControl with the fixtures', () => {
  it('suggests the address typed, first', async () => {
    const root = `${resolve(import.meta.dirname, 'fixtures')}/`
    const opened = await openFromCollection(
      'http://fixtures.test/vacone/indirizzi-index/collection.json',
      { fetch: fileFetch(root) },
    )
    if (!('search' in opened)) throw new Error(`unsupported: ${opened.unsupported}`)
    const ui = mount(opened.search)
    ui.type('via san giovanni 1')
    await vi.waitFor(() => expect(ui.options().length).toBeGreaterThan(0), { timeout: 5000 })
    expect(ui.options()[0].textContent).toBe('VIA SAN GIOVANNI 1')
  })

  it('reads no more Parquet when the text is typed key by key than when it is sent at once', async () => {
    const root = resolve(import.meta.dirname, 'fixtures') + '/'
    const url = 'http://fixtures.test/data/indirizzi-index/collection.json'
    const text = 'Vacone, via san giovanni 1'
    const parquet = (files: ReturnType<typeof fileFetch>) =>
      files.log.filter((entry) => entry.url.endsWith('.parquet')).length
    const open = async (files: ReturnType<typeof fileFetch>) => {
      const opened = await openFromCollection(url, { fetch: files })
      if (!('search' in opened)) throw new Error('unsupported: ' + opened.unsupported)
      files.delay = 25
      files.log.length = 0
      return opened.search
    }

    const onceFiles = fileFetch(root)
    const once = mount(await open(onceFiles), fakeMap(), { debounceMs: 5 })
    once.type(text)
    await vi.waitFor(() => expect(once.options().length).toBeGreaterThan(0), { timeout: 5000 })
    const atOnce = parquet(onceFiles)

    const keyedFiles = fileFetch(root)
    const keyed = mount(await open(keyedFiles), fakeMap(), { debounceMs: 5 })
    // Each key comes after its debounce has run, while the search it started is in flight.
    for (let end = 1; end <= text.length; end++) {
      keyed.type(text.slice(0, end))
      await new Promise((resolve) => setTimeout(resolve, 12))
    }
    await vi.waitFor(() => expect(keyed.options().length).toBeGreaterThan(0), { timeout: 5000 })
    await new Promise((resolve) => setTimeout(resolve, 100))

    expect(atOnce).toBeGreaterThan(0)
    expect(parquet(keyedFiles)).toBeLessThanOrEqual(atOnce)
  }, 20000)
})
