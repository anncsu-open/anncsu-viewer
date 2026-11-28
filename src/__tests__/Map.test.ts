import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

// Mock pmtiles
vi.mock('pmtiles', () => ({
  Protocol: vi.fn().mockImplementation(function () {
    return {
      tile: vi.fn(),
    }
  }),
}))

// MapLibre loads the style after the map is created and then fires 'load'.
// The mock fires it on the next microtask, unless a test holds it back.
let autoLoad = true

type Handler = (...args: unknown[]) => void

function loadMap(map: { _handlers: Record<string, Handler[]> }) {
  for (const handler of map._handlers.load ?? []) handler()
}

// Mock maplibre-gl
vi.mock('maplibre-gl', () => ({
  Map: vi.fn().mockImplementation(function (opts: any) {
    const handlers: Record<string, Handler[]> = {}
    return {
      _opts: opts,
      _handlers: handlers,
      flyTo: vi.fn(),
      fitBounds: vi.fn(),
      addControl: vi.fn(),
      addSource: vi.fn(),
      addLayer: vi.fn(),
      getLayer: vi.fn(() => false),
      getSource: vi.fn(() => false),
      removeLayer: vi.fn(),
      removeSource: vi.fn(),
      getCanvas: vi.fn(() => ({ style: {} })),
      on: vi.fn((event: string, layerOrCb: string | Handler, cb?: Handler) => {
        const key = cb ? `${event}:${layerOrCb}` : event
        const handler = (cb ?? layerOrCb) as Handler
        ;(handlers[key] ??= []).push(handler)
        if (key === 'load' && autoLoad) queueMicrotask(() => handler())
      }),
    }
  }),
  NavigationControl: vi.fn(),
  Popup: vi.fn().mockImplementation(function () {
    return {
      setLngLat: vi.fn().mockReturnThis(),
      setHTML: vi.fn().mockReturnThis(),
      addTo: vi.fn().mockReturnThis(),
      remove: vi.fn(),
    }
  }),
  addProtocol: vi.fn(),
  setWorkerUrl: vi.fn(),
}))

// Mock config to comunale mode (uses parquet for bounds)
vi.mock('@/config', () => ({
  appConfig: {
    comuneName: 'del Comune di Test',
    dataBaseUrl: 'http://localhost:5173',
    appMode: 'comunale',
    isNazionale: false,
  },
}))

// Mock DuckDB executeQuery
vi.mock('@/services/duckdb', () => ({
  executeQuery: vi.fn(),
}))

// Mock layer service
vi.mock('@/services/layer', () => ({
  addGeoJsonLayerAndReturnLegend: vi.fn(),
}))

import { executeQuery } from '@/services/duckdb'
import { addGeoJsonLayerAndReturnLegend } from '@/services/layer'
import { useAppStore } from '@/store/app.store'
import * as maplibregl from 'maplibre-gl'

const mockedExecuteQuery = vi.mocked(executeQuery)
const MockedMap = vi.mocked(maplibregl.Map)

function makeGeoMetadata(bbox: [number, number, number, number]) {
  return JSON.stringify({
    version: '1.1.0',
    primary_column: 'geometry',
    columns: {
      geometry: {
        encoding: 'WKB',
        bbox,
        geometry_types: ['Point'],
      },
    },
  })
}

function metadataResponse(geoJson: string) {
  return {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [0, 0] },
        properties: { value: geoJson },
      },
    ],
  } as any
}

function minMaxResponse(minX: number, minY: number, maxX: number, maxY: number) {
  return {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [0, 0] },
        properties: { min_x: minX, min_y: minY, max_x: maxX, max_y: maxY },
      },
    ],
  } as any
}

describe('Map', () => {
  beforeEach(() => {
    const pinia = createPinia()
    setActivePinia(pinia)
    vi.clearAllMocks()
    autoLoad = true
  })

  // MapLibre 6 looks for its worker next to its own module, which the
  // bundle does not keep; the worker has to be passed in.
  it('points MapLibre at its bundled worker before creating the map', async () => {
    mockedExecuteQuery.mockResolvedValue(undefined)

    const MapComponent = (await import('@/components/Map.vue')).default
    mount(MapComponent, { global: { plugins: [createPinia()] } })
    await flushPromises()

    const setWorkerUrl = vi.mocked(maplibregl.setWorkerUrl)
    expect(setWorkerUrl).toHaveBeenCalledWith(expect.stringMatching(/maplibre-gl-worker\.mjs/))
    expect(setWorkerUrl.mock.invocationCallOrder[0]).toBeLessThan(
      MockedMap.mock.invocationCallOrder[0],
    )
  })

  it('reads bbox from GeoParquet metadata to set initial bounds', async () => {
    const bbox: [number, number, number, number] = [6.7, 35.5, 18.51, 47.08]

    mockedExecuteQuery.mockImplementation(async (query: string) => {
      if (query.includes('parquet_kv_metadata')) {
        return metadataResponse(makeGeoMetadata(bbox))
      }
      return undefined
    })

    const MapComponent = (await import('@/components/Map.vue')).default
    mount(MapComponent, { global: { plugins: [createPinia()] } })
    await flushPromises()

    expect(mockedExecuteQuery).toHaveBeenCalledWith(expect.stringContaining('parquet_kv_metadata'))

    const mapOpts = MockedMap.mock.calls[0]?.[0] as any
    expect(mapOpts.bounds).toEqual([
      [6.7, 35.5],
      [18.51, 47.08],
    ])
  })

  it('adapts bounds when GeoParquet bbox changes', async () => {
    const bbox: [number, number, number, number] = [9.0, 44.0, 11.0, 46.0]

    mockedExecuteQuery.mockImplementation(async (query: string) => {
      if (query.includes('parquet_kv_metadata')) {
        return metadataResponse(makeGeoMetadata(bbox))
      }
      return undefined
    })

    const MapComponent = (await import('@/components/Map.vue')).default
    mount(MapComponent, { global: { plugins: [createPinia()] } })
    await flushPromises()

    const mapOpts = MockedMap.mock.calls[0]?.[0] as any
    expect(mapOpts.bounds).toEqual([
      [9.0, 44.0],
      [11.0, 46.0],
    ])
  })

  it('falls back to MIN/MAX query when metadata read fails', async () => {
    mockedExecuteQuery.mockImplementation(async (query: string) => {
      if (query.includes('parquet_kv_metadata')) {
        throw new Error('metadata query failed')
      }
      if (query.includes('MIN(longitude)')) {
        return minMaxResponse(7.0, 36.0, 18.0, 47.0)
      }
      return undefined
    })

    const MapComponent = (await import('@/components/Map.vue')).default
    mount(MapComponent, { global: { plugins: [createPinia()] } })
    await flushPromises()

    const mapOpts = MockedMap.mock.calls[0]?.[0] as any
    expect(mapOpts.bounds).toEqual([
      [7.0, 36.0],
      [18.0, 47.0],
    ])
  })

  it('adds a highlighted point layer when an address is selected', async () => {
    const bbox: [number, number, number, number] = [6.7, 35.5, 18.51, 47.08]

    mockedExecuteQuery.mockImplementation(async (query: string) => {
      if (query.includes('parquet_kv_metadata')) {
        return metadataResponse(makeGeoMetadata(bbox))
      }
      return undefined
    })

    const MapComponent = (await import('@/components/Map.vue')).default
    const pinia = createPinia()
    mount(MapComponent, { global: { plugins: [pinia] } })
    await flushPromises()

    const mapInstance = MockedMap.mock.results[0].value
    const store = useAppStore(pinia)

    // Select an address
    store.setSelectedCoordinates([12.5, 42.0])
    await flushPromises()

    // Should add a source and layer for the highlighted point
    expect(mapInstance.addSource).toHaveBeenCalledWith(
      'selected-address',
      expect.objectContaining({ type: 'geojson' }),
    )
    expect(mapInstance.addLayer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'selected-address-point',
        source: 'selected-address',
        type: 'circle',
        paint: expect.objectContaining({
          'circle-color': '#FF6B35',
        }),
      }),
    )
  })

  it('removes the highlighted point when selectedCoordinates becomes null', async () => {
    const bbox: [number, number, number, number] = [6.7, 35.5, 18.51, 47.08]

    mockedExecuteQuery.mockImplementation(async (query: string) => {
      if (query.includes('parquet_kv_metadata')) {
        return metadataResponse(makeGeoMetadata(bbox))
      }
      return undefined
    })

    const MapComponent = (await import('@/components/Map.vue')).default
    const pinia = createPinia()
    mount(MapComponent, { global: { plugins: [pinia] } })
    await flushPromises()

    const mapInstance = MockedMap.mock.results[0].value
    const store = useAppStore(pinia)

    // Mock getLayer/getSource to return true (layer exists)
    mapInstance.getLayer = vi.fn(() => true)
    mapInstance.getSource = vi.fn(() => true)

    // Select then deselect
    store.setSelectedCoordinates([12.5, 42.0])
    await flushPromises()

    store.setSelectedCoordinates(null)
    await flushPromises()

    // Should remove the highlighted layer and source
    expect(mapInstance.removeLayer).toHaveBeenCalledWith('selected-address-point')
    expect(mapInstance.removeSource).toHaveBeenCalledWith('selected-address')
  })

  it('resets map view to default bounds when resetView is triggered', async () => {
    const bbox: [number, number, number, number] = [6.7, 35.5, 18.51, 47.08]

    mockedExecuteQuery.mockImplementation(async (query: string) => {
      if (query.includes('parquet_kv_metadata')) {
        return metadataResponse(makeGeoMetadata(bbox))
      }
      return undefined
    })

    const MapComponent = (await import('@/components/Map.vue')).default
    const pinia = createPinia()
    mount(MapComponent, { global: { plugins: [pinia] } })
    await flushPromises()

    const mapInstance = MockedMap.mock.results[0].value
    const store = useAppStore(pinia)

    // Select an address, then clear
    store.setSelectedCoordinates([12.5, 42.0])
    await flushPromises()

    store.setSelectedCoordinates(null)
    store.triggerResetView()
    await flushPromises()

    // Should call fitBounds with the default bounds
    expect(mapInstance.fitBounds).toHaveBeenCalledWith(
      [
        [6.7, 35.5],
        [18.51, 47.08],
      ],
      { padding: 20 },
    )
  })

  // The bounds wait for DuckDB, which can take seconds on the first load,
  // and the search answers sooner: what is chosen or cleared meanwhile must
  // reach the map once it exists.
  describe('a selection made before the map exists', () => {
    const comune: [number, number, number, number] = [12.63, 42.37, 12.66, 42.39]

    async function mountWithPendingBounds() {
      let resolveBounds!: () => void
      mockedExecuteQuery.mockImplementation((query: string) => {
        if (query.includes('parquet_kv_metadata')) {
          return new Promise((resolve) => {
            resolveBounds = () => resolve(metadataResponse(makeGeoMetadata(comune)))
          })
        }
        return Promise.resolve(undefined)
      })
      const MapComponent = (await import('@/components/Map.vue')).default
      const pinia = createPinia()
      mount(MapComponent, { global: { plugins: [pinia] } })
      await flushPromises()
      expect(MockedMap).not.toHaveBeenCalled()
      async function ready() {
        resolveBounds()
        await flushPromises()
        return MockedMap.mock.results[0].value
      }
      return { store: useAppStore(pinia), ready }
    }

    it('opens on the comune and then fits a street chosen while the bounds load', async () => {
      const { store, ready } = await mountWithPendingBounds()
      store.setSelectedBbox([12.64, 42.38, 12.65, 42.39])
      const map = await ready()

      expect(map._opts.bounds).toEqual([
        [12.63, 42.37],
        [12.66, 42.39],
      ])
      expect(map.fitBounds).toHaveBeenCalledTimes(1)
      expect(map.fitBounds).toHaveBeenCalledWith(
        [
          [12.64, 42.38],
          [12.65, 42.39],
        ],
        { padding: 40, maxZoom: 18 },
      )
    })

    it('flies to an address chosen while the bounds load and highlights it', async () => {
      const { store, ready } = await mountWithPendingBounds()
      store.setSelectedCoordinates([12.645, 42.384])
      const map = await ready()

      expect(map.flyTo).toHaveBeenCalledWith({ center: [12.645, 42.384], zoom: 18 })
      expect(map.addSource).toHaveBeenCalledWith(
        'selected-address',
        expect.objectContaining({ type: 'geojson' }),
      )
    })

    it('waits for the map to load before applying the selection', async () => {
      autoLoad = false
      const { store, ready } = await mountWithPendingBounds()
      store.setSelectedCoordinates([12.645, 42.384])
      const map = await ready()

      // MapLibre takes no source before its style has loaded.
      expect(map.flyTo).not.toHaveBeenCalled()
      expect(map.addSource).not.toHaveBeenCalled()
      loadMap(map)
      expect(map.flyTo).toHaveBeenCalledTimes(1)
      expect(map.addSource).toHaveBeenCalledWith(
        'selected-address',
        expect.objectContaining({ type: 'geojson' }),
      )
    })

    it('takes a reset made while the bounds load, so the next one works too', async () => {
      const { store, ready } = await mountWithPendingBounds()
      store.triggerResetView()
      const map = await ready()
      expect(store.resetView).toBe(false)

      store.triggerResetView()
      await flushPromises()
      expect(map.fitBounds).toHaveBeenLastCalledWith(
        [
          [12.63, 42.37],
          [12.66, 42.39],
        ],
        { padding: 20 },
      )
    })
  })

  describe('layer query in comunale mode', () => {
    async function mountWithQuery() {
      mockedExecuteQuery.mockResolvedValue(undefined)
      const MapComponent = (await import('@/components/Map.vue')).default
      const pinia = createPinia()
      const store = useAppStore(pinia)
      const query = "SELECT * FROM read_parquet('http://localhost:5173/data/anncsu-indirizzi.parquet')"
      store.setQuery(query)
      mount(MapComponent, { global: { plugins: [pinia] } })
      await flushPromises()
      return { store, query }
    }

    it('draws the layer from the query set before the map mounts', async () => {
      const { query } = await mountWithQuery()
      expect(vi.mocked(addGeoJsonLayerAndReturnLegend)).toHaveBeenCalledTimes(1)
      expect(vi.mocked(addGeoJsonLayerAndReturnLegend).mock.calls[0][1]).toBe(query)
    })

    it('does not draw it again when an address or a street is chosen or the view is reset', async () => {
      const { store } = await mountWithQuery()
      const mapInstance = MockedMap.mock.results[0].value

      store.setSelectedCoordinates([12.5, 42.0])
      await flushPromises()
      store.setSelectedBbox([12.6, 42.3, 12.7, 42.4])
      await flushPromises()
      store.setSelectedCoordinates(null)
      store.triggerResetView()
      await flushPromises()

      expect(vi.mocked(addGeoJsonLayerAndReturnLegend)).toHaveBeenCalledTimes(1)
      expect(mapInstance.flyTo).toHaveBeenCalledTimes(1)
      // One fit for the street, one for the reset.
      expect(mapInstance.fitBounds).toHaveBeenCalledTimes(2)
    })
  })
})
