import type { Map as MaplibreMap } from 'maplibre-gl'
import { expectTypeOf, test } from 'vitest'
import type { AddressSearchControl, MapLike } from '../src/index.js'

test('a maplibre-gl Map is a MapLike and accepts the control', () => {
  expectTypeOf<MaplibreMap>().toExtend<MapLike>()
  expectTypeOf<AddressSearchControl>().toExtend<Parameters<MaplibreMap['addControl']>[0]>()
})
