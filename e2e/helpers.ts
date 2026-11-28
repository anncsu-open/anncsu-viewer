import type { Page } from '@playwright/test'

/**
 * Hold the requests matching `url` until the returned function is called,
 * then pass them on to the route added before, if any, or to the network.
 * The page's routes also see the requests that DuckDB makes from its worker.
 */
export async function hold(page: Page, url: string) {
  let release!: () => void
  const released = new Promise<void>((resolve) => (release = resolve))
  await page.route(url, async (route) => {
    await released
    await route.fallback()
  })
  return release
}

/**
 * Delay the requests matching `url`, as a slow network would: the nth of them
 * (from 0) by `delayOf(n)` milliseconds.
 */
export async function slow(page: Page, url: string, delayOf: (n: number) => number) {
  let sent = 0
  await page.route(url, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, delayOf(sent++)))
    await route.continue()
  })
}

/** The DuckDB query errors the page logs, as SearchBar and Map report them. */
export function queryErrors(page: Page): string[] {
  const errors: string[] = []
  page.on('console', (message) => {
    if (message.type() === 'error' && message.text().includes('Error executing query')) {
      errors.push(message.text())
    }
  })
  return errors
}

/** The searches are about the data: no basemap and no national PMTiles. */
export async function skipMapTiles(page: Page) {
  await page.route('https://tile.openstreetmap.org/**', (route) => route.abort())
  await page.route('**/anncsu-indirizzi.pmtiles', (route) => route.abort())
}

/**
 * Wait until the map asks for the OpenStreetMap tile that holds `point`, at
 * `minZoom` or closer, which tells that the map has moved there. skipMapTiles
 * aborts the tiles, but their requests still say where the map looks.
 */
export function waitForTileAt(page: Page, [lon, lat]: [number, number], minZoom: number) {
  return page.waitForRequest((request) => {
    const tile = /tile\.openstreetmap\.org\/(\d+)\/(\d+)\/(\d+)\.png$/.exec(request.url())
    if (!tile) return false
    const [z, x, y] = tile.slice(1).map(Number) as [number, number, number]
    if (z < minZoom) return false
    // The tile numbers of the Web Mercator grid at zoom z.
    const n = 2 ** z
    const radians = (lat * Math.PI) / 180
    const tileX = Math.floor(((lon + 180) / 360) * n)
    const tileY = Math.floor(
      ((1 - Math.log(Math.tan(radians) + 1 / Math.cos(radians)) / Math.PI) / 2) * n,
    )
    return x === tileX && y === tileY
  })
}
