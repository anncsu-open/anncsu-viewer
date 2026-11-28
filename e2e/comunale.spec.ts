import { expect, test, type Page } from '@playwright/test'
import { hold, queryErrors, skipMapTiles, waitForTileAt } from './helpers'

// The search reads the address index of Vacone alone, from the geocoder
// package's test fixtures. The map layer is a DuckDB query over Vacone's
// addresses in one GeoParquet file, read over HTTP.

// The middle of the bbox of VIA SAN GIOVANNI in Vacone.
const VIA_SAN_GIOVANNI: [number, number] = [12.64452, 42.384322]

test.beforeEach(async ({ page }) => {
  await skipMapTiles(page)
})

function searchInput(page: Page) {
  return page.getByTestId('address-input')
}

// The times the map layer is drawn: layer.ts logs each time it draws the
// layer from the query's rows.
function layerDraws(page: Page): string[] {
  const draws: string[] = []
  page.on('console', (message) => {
    if (message.text().startsWith('Data returned:')) draws.push(message.text())
  })
  return draws
}

// The query the map layer draws, as the store holds it. Vue leaves the app
// on its mount element in production builds too. A string, because the e2e
// code is type-checked without the DOM library.
function layerQuery(page: Page): Promise<string> {
  return page.evaluate<string>(
    "document.querySelector('#app').__vue_app__.config.globalProperties.$pinia.state.value.app.query",
  )
}

test('finds an address and selects it', async ({ page }) => {
  const errors = queryErrors(page)
  await page.goto('/')
  const input = searchInput(page)

  await input.fill('via san giovanni 1')
  const first = page.getByTestId('address-suggestion').first()
  await expect(first).toHaveText('VIA SAN GIOVANNI 1')
  await first.click()
  await expect(input).toHaveValue('VIA SAN GIOVANNI 1')
  await expect(page.getByTestId('address-suggestion')).toHaveCount(0)
  expect(errors).toEqual([])
})

test('suggests an address typed before the index arrives', async ({ page }) => {
  const release = await hold(page, '**/e2e-data/indirizzi-index/**')
  await page.goto('/')

  await searchInput(page).fill('via san giovanni 1')
  await expect(page.getByTestId('search-loading')).toHaveText('caricamento...')
  await expect(page.getByTestId('address-suggestion')).toHaveCount(0)

  release()
  await expect(page.getByTestId('address-suggestion').first()).toHaveText('VIA SAN GIOVANNI 1')
})

test('lists the numbers of a chosen street', async ({ page }) => {
  await page.goto('/')
  const input = searchInput(page)

  await input.fill('via san giovanni')
  const street = page.getByTestId('address-suggestion').first()
  await expect(street).toHaveText('VIA SAN GIOVANNI')
  // The map starts on the whole comune, a few zoom levels out.
  const fitted = waitForTileAt(page, VIA_SAN_GIOVANNI, 17)
  await street.click()

  await expect(input).toHaveValue('VIA SAN GIOVANNI ')
  const numbers = page.getByTestId('address-suggestion')
  await expect(numbers).toHaveCount(50)
  await expect(numbers.first()).toHaveText('VIA SAN GIOVANNI 1')
  await expect(page.getByTestId('more-numbers')).toHaveText('... e altri 3 risultati')
  await fitted
})

test('fits a street chosen before the map is ready', async ({ page }) => {
  // The map waits for DuckDB to read the file's bounds; the search does not.
  const release = await hold(page, '**/e2e-data/anncsu-indirizzi.parquet')
  await page.goto('/')
  const input = searchInput(page)

  await input.fill('via san giovanni')
  const street = page.getByTestId('address-suggestion').first()
  await expect(street).toHaveText('VIA SAN GIOVANNI')
  await street.click()
  await expect(page.getByTestId('address-suggestion').first()).toHaveText('VIA SAN GIOVANNI 1')

  const fitted = waitForTileAt(page, VIA_SAN_GIOVANNI, 17)
  release()
  await fitted
})

test('keeps the map layer query when choosing and clearing', async ({ page }) => {
  const errors = queryErrors(page)
  const draws = layerDraws(page)
  await page.goto('/')
  await expect.poll(() => draws.length).toBe(1)
  const query = await layerQuery(page)
  expect(query).toContain("read_parquet('http://localhost:4174/e2e-data/anncsu-indirizzi.parquet')")

  // A changed query would read the file again.
  const reads: string[] = []
  page.on('request', (request) => {
    if (request.url().endsWith('/anncsu-indirizzi.parquet')) reads.push(request.url())
  })
  const input = searchInput(page)
  const first = page.getByTestId('address-suggestion').first()
  await input.fill('via san giovanni')
  await expect(first).toHaveText('VIA SAN GIOVANNI')
  await first.click()
  await expect(first).toHaveText('VIA SAN GIOVANNI 1')
  expect(await layerQuery(page)).toBe(query)
  await first.click()
  await expect(input).toHaveValue('VIA SAN GIOVANNI 1')
  expect(await layerQuery(page)).toBe(query)
  await page.getByTitle('Cancella ricerca').click()
  await expect(input).toHaveValue('')
  expect(await layerQuery(page)).toBe(query)

  expect(reads).toEqual([])
  expect(draws).toHaveLength(1)
  expect(errors).toEqual([])
})
