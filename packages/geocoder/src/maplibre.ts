// A MapLibre control with a search box for a STAC collection's address search.
// It follows the shape of an `IControl` but never imports `maplibre-gl`: it
// uses only the map handed to `onAdd`, through the small `MapLike` interface.

import type { Address, Street } from './addresses.js'
import type { Place } from './gazetteer.js'
import type { Suggestion } from './geocoder.js'
import type { CollectionSearch } from './open.js'

export interface AddressSearchStrings {
  /** The input's accessible name. */
  label: string
  placeholder: string
  noResults: string
  error: string
}

/** The part of a MapLibre map the control uses. */
export interface MapLike {
  addSource(id: string, source: object): void
  getSource(id: string): unknown
  addLayer(layer: object): void
  getLayer(id: string): unknown
  removeLayer(id: string): void
  removeSource(id: string): void
  fitBounds(bounds: [number, number, number, number], options?: object): void
  flyTo(options: { center: [number, number]; zoom: number }): void
  /** MapLibre's own return type is `boolean | void`; only `true` counts as loaded. */
  isStyleLoaded(): boolean | void
  once(event: 'load' | 'styledata' | 'idle', handler: () => void): void
}

export type AddressSearchResult = Place | Street | Address | Suggestion

export interface AddressSearchControlOptions {
  search: CollectionSearch
  strings: AddressSearchStrings
  /** At most this many options; 8 when omitted. */
  limit?: number
  /** Wait this long after the last keystroke before searching; 120 when omitted. */
  debounceMs?: number
  /** The zoom a chosen address is shown at; 17 when omitted. */
  addressZoom?: number
}

/** Id of the point's source and of its layer. */
const POINT_ID = 'anncsu-address-point'
const STYLE_ID = 'anncsu-address-search-style'
const FIT_OPTIONS = { padding: 40 }

/** How a chosen address is drawn: a visible point with a white outline. */
const POINT_PAINT = {
  'circle-radius': 8,
  'circle-color': '#d6336c',
  'circle-stroke-color': '#ffffff',
  'circle-stroke-width': 2,
}

const CSS = `
.anncsu-address-search { position: relative; width: min(22rem, 70vw); font: 14px/1.3 system-ui, sans-serif; }
.anncsu-address-search input { box-sizing: border-box; width: 100%; padding: 0.55rem 0.7rem; border: 1px solid #767676; border-radius: 4px; font: inherit; color: #1a1a1a; background: #fff; }
.anncsu-address-search ul { position: absolute; z-index: 1; left: 0; right: 0; max-height: 16rem; margin: 2px 0 0; padding: 0; overflow-y: auto; list-style: none; border: 1px solid #767676; border-radius: 4px; color: #1a1a1a; background: #fff; }
.anncsu-address-search ul[hidden] { display: none; }
.anncsu-address-search li { padding: 0.45rem 0.7rem; cursor: pointer; }
.anncsu-address-search li[aria-selected="true"], .anncsu-address-search li:hover { color: #fff; background: #1a56a0; }
.anncsu-address-search .anncsu-address-search-status { padding: 0.3rem 0.7rem; color: #1a1a1a; background: #fff; border-radius: 4px; }
.anncsu-address-search .anncsu-address-search-status:empty { display: none; }
`

let instances = 0

/** Keeps the focus in the input, so its blur does not close the list before a click. */
const keepFocus = (event: Event): void => event.preventDefault()

type Handlers = {
  select: Array<(result: AddressSearchResult) => void>
  clear: Array<() => void>
}

export class AddressSearchControl {
  private readonly search: CollectionSearch
  private readonly strings: AddressSearchStrings
  private readonly limit: number
  private readonly debounceMs: number
  private readonly addressZoom: number
  private readonly id = `anncsu-address-search-${++instances}`
  private readonly handlers: Handlers = { select: [], clear: [] }

  private map: MapLike | undefined
  private element: HTMLElement | undefined
  private input!: HTMLInputElement
  private list!: HTMLUListElement
  private status!: HTMLElement

  private results: AddressSearchResult[] = []
  private active = -1
  private timer: ReturnType<typeof setTimeout> | undefined
  private controller: AbortController | undefined
  private generation = 0
  private point: [number, number] | undefined
  /** The handlers of the wait in progress; a handler of an older wait does nothing. */
  private wait: object | undefined

  constructor(options: AddressSearchControlOptions) {
    this.search = options.search
    this.strings = options.strings
    this.limit = options.limit ?? 8
    this.debounceMs = options.debounceMs ?? 120
    this.addressZoom = options.addressZoom ?? 17
  }

  onAdd(map: MapLike): HTMLElement {
    this.map = map
    injectStyle()

    const root = document.createElement('div')
    root.className = 'maplibregl-ctrl anncsu-address-search'

    const input = document.createElement('input')
    input.type = 'text'
    input.setAttribute('role', 'combobox')
    input.setAttribute('aria-label', this.strings.label)
    input.setAttribute('aria-autocomplete', 'list')
    input.setAttribute('aria-expanded', 'false')
    input.setAttribute('aria-controls', `${this.id}-list`)
    input.autocomplete = 'off'
    input.placeholder = this.strings.placeholder

    const list = document.createElement('ul')
    list.id = `${this.id}-list`
    list.setAttribute('role', 'listbox')
    list.setAttribute('aria-label', this.strings.label)
    list.hidden = true

    const status = document.createElement('div')
    status.className = 'anncsu-address-search-status'
    status.setAttribute('role', 'status')
    status.setAttribute('aria-live', 'polite')

    root.append(input, list, status)
    this.element = root
    this.input = input
    this.list = list
    this.status = status

    input.addEventListener('input', this.onInput)
    input.addEventListener('keydown', this.onInputKeydown)
    input.addEventListener('blur', this.close)
    list.addEventListener('pointerdown', keepFocus)
    list.addEventListener('mousedown', keepFocus)
    list.addEventListener('click', this.onOptionClick)
    document.addEventListener('keydown', this.onDocumentKeydown)
    document.addEventListener('pointerdown', this.onDocumentPointerDown)
    return root
  }

  onRemove(): void {
    this.cancelSearch()
    document.removeEventListener('keydown', this.onDocumentKeydown)
    document.removeEventListener('pointerdown', this.onDocumentPointerDown)
    this.wait = undefined
    this.removePoint()
    this.element?.remove()
    this.element = undefined
    this.map = undefined
    this.handlers.select = []
    this.handlers.clear = []
  }

  on(event: 'select', handler: (result: AddressSearchResult) => void): () => void
  on(event: 'clear', handler: () => void): () => void
  on(event: 'select' | 'clear', handler: never): () => void {
    const list = this.handlers[event] as Array<unknown>
    list.push(handler)
    return () => {
      const at = list.indexOf(handler)
      if (at >= 0) list.splice(at, 1)
    }
  }

  /** Empties the input, removes the point and emits `clear`. */
  clear(): void {
    if (this.input) this.input.value = ''
    this.reset()
  }

  // Input

  private readonly onInput = (): void => {
    // The running search is not aborted here: the next one starts after the debounce, and
    // aborting first would drop the shared reads it still needs. Bumping the generation
    // is enough for an answer to older text to be dropped.
    clearTimeout(this.timer)
    this.timer = undefined
    this.generation++
    const text = this.input.value.trim()
    if (!text) {
      this.reset()
      return
    }
    this.timer = setTimeout(() => void this.run(text), this.debounceMs)
  }

  private readonly onInputKeydown = (event: KeyboardEvent): void => {
    const last = this.results.length - 1
    if (event.key === 'ArrowDown' && last >= 0) {
      event.preventDefault()
      this.openList()
      this.activate(Math.min(this.active + 1, last))
    } else if (event.key === 'ArrowUp' && last >= 0) {
      event.preventDefault()
      this.openList()
      this.activate(Math.max(this.active - 1, 0))
    } else if (event.key === 'Enter' && this.isOpen() && this.active >= 0) {
      event.preventDefault()
      this.select(this.results[this.active])
    } else if (event.key === 'Escape') {
      this.close()
    }
  }

  private readonly onDocumentKeydown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') this.close()
  }

  private readonly onDocumentPointerDown = (event: Event): void => {
    if (this.element && !this.element.contains(event.target as Node)) this.close()
  }

  // Selecting on click, not on pointerdown, so a touch drag that scrolls the list selects nothing.
  private readonly onOptionClick = (event: Event): void => {
    const option = (event.target as Element).closest('[role="option"]')
    if (!option) return
    this.select(this.results[Number(option.getAttribute('data-index'))])
  }

  // Searching

  private cancelSearch(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    this.controller?.abort()
    this.controller = undefined
    this.generation++
  }

  private async run(text: string): Promise<void> {
    // Aborted on the line before the new query starts, so a read both need stays shared.
    this.controller?.abort()
    const controller = new AbortController()
    this.controller = controller
    const generation = ++this.generation
    const options = { limit: this.limit, signal: controller.signal }
    try {
      const results = await this.query(text, options)
      if (generation !== this.generation) return
      this.show(results)
    } catch {
      // An aborted or superseded search says nothing: a newer one is on its way.
      if (generation !== this.generation || controller.signal.aborted) return
      this.showMessage(this.strings.error)
    }
  }

  private query(
    text: string,
    options: { limit: number; signal: AbortSignal },
  ): Promise<AddressSearchResult[]> {
    const { search } = this
    if (search.kind === 'geocoder') return search.geocoder.suggest(text, options)
    if (search.kind === 'addresses')
      return search.addresses.suggest(search.codiceIstat, text, options)
    return search.gazetteer.search(text, options)
  }

  // List

  private show(results: AddressSearchResult[]): void {
    this.results = results
    this.active = -1
    this.input.removeAttribute('aria-activedescendant')
    this.status.textContent = ''
    this.list.replaceChildren(
      ...results.map((result, index) => {
        const option = document.createElement('li')
        option.id = `${this.id}-option-${index}`
        option.setAttribute('role', 'option')
        option.setAttribute('aria-selected', 'false')
        option.setAttribute('data-index', String(index))
        option.textContent = result.label
        return option
      }),
    )
    if (results.length === 0) {
      this.close()
      this.status.textContent = this.strings.noResults
    } else if (document.activeElement === this.input) {
      this.openList()
    } else {
      this.close()
    }
  }

  private showMessage(text: string): void {
    this.results = []
    this.list.replaceChildren()
    this.close()
    this.status.textContent = text
  }

  private isOpen(): boolean {
    return this.input?.getAttribute('aria-expanded') === 'true'
  }

  private openList(): void {
    if (this.results.length === 0) return
    this.list.hidden = false
    this.input.setAttribute('aria-expanded', 'true')
  }

  private readonly close = (): void => {
    if (!this.input) return
    this.list.hidden = true
    this.input.setAttribute('aria-expanded', 'false')
    this.input.removeAttribute('aria-activedescendant')
    this.active = -1
    for (const option of this.list.children) option.setAttribute('aria-selected', 'false')
  }

  private activate(index: number): void {
    this.active = index
    const options = [...this.list.children]
    options.forEach((option, at) => option.setAttribute('aria-selected', String(at === index)))
    this.input.setAttribute('aria-activedescendant', options[index].id)
    options[index].scrollIntoView?.({ block: 'nearest' })
  }

  // Selecting

  private select(result: AddressSearchResult | undefined): void {
    if (!result) return
    this.cancelSearch()
    this.close()
    this.status.textContent = ''
    if (result.type === 'place') {
      this.map?.fitBounds(result.bbox, FIT_OPTIONS)
      if (this.search.kind === 'geocoder') {
        // The street comes next, inside this comune.
        this.input.value = `${result.name}, `
        this.input.focus()
      } else {
        this.input.value = result.label
      }
    } else if (result.type === 'street') {
      this.map?.fitBounds(result.bbox, FIT_OPTIONS)
      this.input.value = result.label
    } else {
      this.input.value = result.label
      this.showPoint(result.point)
      this.map?.flyTo({ center: result.point, zoom: this.addressZoom })
    }
    for (const handler of [...this.handlers.select]) handler(result)
  }

  private reset(): void {
    this.cancelSearch()
    this.results = []
    this.list?.replaceChildren()
    if (this.status) this.status.textContent = ''
    this.close()
    this.removePoint()
    for (const handler of [...this.handlers.clear]) handler()
  }

  // The point on the map

  private showPoint(point: [number, number]): void {
    this.point = point
    this.flushPoint()
  }

  /** Draws the pending point once the style is ready; until then waits for it. */
  private flushPoint(): void {
    const { map, point } = this
    if (!map || !point) return
    // Not `!isStyleLoaded()`: MapLibre's type allows `void`.
    if (map.isStyleLoaded() !== true) {
      this.arm(map)
      return
    }
    const data = {
      type: 'Feature',
      properties: {},
      geometry: { type: 'Point', coordinates: point },
    }
    const source = map.getSource(POINT_ID) as { setData(data: object): void } | undefined
    if (source) source.setData(data)
    else map.addSource(POINT_ID, { type: 'geojson', data })
    if (!map.getLayer(POINT_ID)) {
      map.addLayer({ id: POINT_ID, type: 'circle', source: POINT_ID, paint: POINT_PAINT })
    }
  }

  /**
   * Waits for the style to be ready. `load` fires once per map and tile loads
   * fire no `styledata`, so `idle` is also awaited. The first event to fire
   * retries; the handlers of that round that stay registered do nothing.
   */
  private arm(map: MapLike): void {
    const wait = {}
    this.wait = wait
    const retry = () => {
      if (this.wait !== wait || this.map !== map) return
      this.wait = undefined
      this.flushPoint()
    }
    map.once('load', retry)
    map.once('styledata', retry)
    map.once('idle', retry)
  }

  private removePoint(): void {
    this.point = undefined
    const { map } = this
    if (!map) return
    if (map.getLayer(POINT_ID)) map.removeLayer(POINT_ID)
    if (map.getSource(POINT_ID)) map.removeSource(POINT_ID)
  }
}

function injectStyle(): void {
  if (document.getElementById(STYLE_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = CSS
  document.head.append(style)
}
