import { expect, test, type Page, type Request } from '@playwright/test'
import { hold, queryErrors, skipMapTiles, slow, waitForTileAt } from './helpers'

// The index is the geocoder package's test fixture: a gazetteer of eleven
// comuni, and the addresses of Vacone whole and of some streets of Savona,
// Enna and other comuni. packages/geocoder/test/fixtures/README.md lists
// the facts used here.

// VIA SAN GIOVANNI in Vacone: the middle of its bbox, and its number 1.
const VIA_SAN_GIOVANNI: [number, number] = [12.64452, 42.384322]
const VIA_SAN_GIOVANNI_1: [number, number] = [12.6446199, 42.384079]
// Enna's VIA VALGUARNERA 2, which ANNCSU places outside the comune.
const VIA_VALGUARNERA_2: [number, number] = [14.196848, 37.376112]

test.beforeEach(async ({ page }) => {
  await skipMapTiles(page)
})

function searchInput(page: Page) {
  return page.getByTestId('unified-search-input')
}

async function chooseComune(page: Page, name: string) {
  await searchInput(page).fill(name)
  await page.getByTestId('comune-suggestion').filter({ hasText: name }).click()
  await expect(page.getByTestId('comune-chip')).toContainText(name)
}

test('finds an address in a comune and selects it', async ({ page }) => {
  const errors = queryErrors(page)
  await page.goto('/')
  await chooseComune(page, 'Vacone')

  const input = searchInput(page)
  await input.fill('via san giovanni 1')
  const first = page.getByTestId('address-suggestion').first()
  await expect(first).toHaveText('VIA SAN GIOVANNI 1')
  const shown = waitForTileAt(page, VIA_SAN_GIOVANNI_1, 17)
  await first.click()
  await expect(input).toHaveValue('VIA SAN GIOVANNI 1')
  await expect(page.getByTestId('address-suggestion')).toHaveCount(0)
  await shown
  expect(errors).toEqual([])
})

test('suggests a comune typed before the gazetteer arrives', async ({ page }) => {
  const release = await hold(page, '**/e2e-data/gazetteer/**')
  await page.goto('/')

  await searchInput(page).fill('Vacone')
  await expect(page.getByTestId('search-loading')).toHaveText('caricamento...')
  await expect(page.getByTestId('comune-suggestion')).toHaveCount(0)

  release()
  await expect(page.getByTestId('comune-suggestion')).toHaveText(['Vacone'])
  await expect(page.getByTestId('search-loading')).toHaveCount(0)
})

test("suggests addresses typed while the comune's streets are loading", async ({ page }) => {
  await page.goto('/')
  const input = searchInput(page)
  await input.fill('Vacone')
  // A comune suggestion means both collections are open, so what is held
  // from here on is the comune's streets and numbers.
  const vacone = page.getByTestId('comune-suggestion').filter({ hasText: 'Vacone' })
  await expect(vacone).toBeVisible()

  const release = await hold(page, '**/e2e-data/indirizzi-index/**')
  await vacone.click()
  await input.fill('via san giovanni 1')
  await expect(page.getByTestId('search-loading')).toBeVisible()
  await expect(page.getByTestId('address-suggestion')).toHaveCount(0)

  release()
  await expect(page.getByTestId('address-suggestion').first()).toHaveText('VIA SAN GIOVANNI 1')
})

test('finds an address typed with its comune in one go', async ({ page }) => {
  await page.goto('/')
  const input = searchInput(page)

  await input.fill('Vacone, via san giovanni 1')
  const first = page.getByTestId('address-suggestion').first()
  await expect(first).toHaveText('VIA SAN GIOVANNI 1, Vacone')
  await first.click()
  await expect(page.getByTestId('comune-chip')).toContainText('Vacone')
  // The field takes the street and number, not the label with its comune.
  await expect(input).toHaveValue('VIA SAN GIOVANNI 1')
})

test('offers the comune a typo was meant for', async ({ page }) => {
  await page.goto('/')
  const input = searchInput(page)

  await input.fill('vacnoe')
  const suggestion = page.getByTestId('comune-suggestion')
  await expect(suggestion).toHaveText(['Forse cercavi Vacone'])
  await suggestion.click()
  await expect(page.getByTestId('comune-chip')).toContainText('Vacone')
  await expect(input).toHaveValue('')
})

test('lists the numbers of a chosen street and fits the map to it', async ({ page }) => {
  await page.goto('/')
  await chooseComune(page, 'Vacone')
  const input = searchInput(page)

  await input.fill('via san giovanni')
  const street = page.getByTestId('address-suggestion').first()
  await expect(street).toHaveText('VIA SAN GIOVANNI')
  const fitted = waitForTileAt(page, VIA_SAN_GIOVANNI, 16)
  await street.click()

  await expect(input).toHaveValue('VIA SAN GIOVANNI ')
  // 53 numbers: the list stops at 50 and counts the others.
  const numbers = page.getByTestId('address-suggestion')
  await expect(numbers).toHaveCount(50)
  await expect(numbers.first()).toHaveText('VIA SAN GIOVANNI 1')
  await expect(page.getByTestId('more-numbers')).toHaveText('... e altri 3 risultati')
  await fitted
})

test('finds a number with a letter', async ({ page }) => {
  await page.goto('/')
  await chooseComune(page, 'Vacone')
  const input = searchInput(page)

  await input.fill('via della liberta 12a')
  const first = page.getByTestId('address-suggestion').first()
  await expect(first).toHaveText("VIA DELLA LIBERTA' 12/A")
  await first.click()
  await expect(input).toHaveValue("VIA DELLA LIBERTA' 12/A")
})

test('finds a red number', async ({ page }) => {
  await page.goto('/')
  await chooseComune(page, 'Savona')
  const input = searchInput(page)

  await input.fill('via nizza 10r')
  const first = page.getByTestId('address-suggestion').first()
  await expect(first).toHaveText('VIA NIZZA 10 rosso')
  await first.click()
  await expect(input).toHaveValue('VIA NIZZA 10 rosso')
})

test('notes an address placed outside its comune and shows it where ANNCSU puts it', async ({
  page,
}) => {
  await page.goto('/')

  await searchInput(page).fill('Enna, via valguarnera 2')
  const first = page.getByTestId('address-suggestion').first()
  await expect(first).toContainText('VIA VALGUARNERA 2, Enna')
  await expect(first.getByText('posizione fuori dal comune')).toBeVisible()
  const shown = waitForTileAt(page, VIA_VALGUARNERA_2, 17)
  await first.click()
  await shown
})

test('shows an address chosen before the map is ready', async ({ page }) => {
  // The map waits for the PMTiles header, which skipMapTiles then aborts.
  const release = await hold(page, '**/anncsu-indirizzi.pmtiles')
  await page.goto('/')

  await searchInput(page).fill('Vacone, via san giovanni 1')
  const first = page.getByTestId('address-suggestion').first()
  await expect(first).toHaveText('VIA SAN GIOVANNI 1, Vacone')
  await first.click()
  await expect(searchInput(page)).toHaveValue('VIA SAN GIOVANNI 1')

  const shown = waitForTileAt(page, VIA_SAN_GIOVANNI_1, 17)
  release()
  await shown
})

test("reads a comune's streets once, and a street's numbers once", async ({ page }) => {
  await page.goto('/')
  await chooseComune(page, 'Vacone')
  const input = searchInput(page)
  await input.fill('via san giovanni 1')
  await expect(page.getByTestId('address-suggestion').first()).toHaveText('VIA SAN GIOVANNI 1')

  const reads: string[] = []
  page.on('request', (request) => {
    if (request.url().includes('/indirizzi-index/')) reads.push(request.url())
  })
  // Another number of the same street, then a street name alone.
  await input.fill('via san giovanni 12')
  await expect(page.getByTestId('address-suggestion').first()).toHaveText('VIA SAN GIOVANNI 12')
  await input.fill('via della liberta')
  await expect(page.getByTestId('address-suggestion').first()).toHaveText("VIA DELLA LIBERTA'")
  expect(reads).toEqual([])
  // Another street with a number: the pages of its access points, nothing else.
  await input.fill('piazza san giovanni 3')
  await expect(page.getByTestId('address-suggestion').first()).toHaveText('PIAZZA SAN GIOVANNI 3')
  expect(reads.length).toBeGreaterThan(0)
  expect(reads.filter((url) => !url.endsWith('/civici.parquet'))).toEqual([])
})

test('keeps the answer to the last key when typing fast over a slow network', async ({ page }) => {
  const index = '**/e2e-data/{gazetteer,indirizzi-index}/**'
  const isIndex = (request: Request) =>
    /\/e2e-data\/(gazetteer|indirizzi-index)\//.test(request.url())
  // The first four index requests take 500 ms and the others 50, so some
  // responses come back after others sent later.
  await slow(page, index, (n) => (n < 4 ? 500 : 50))
  const sent: Request[] = []
  const answered: Request[] = []
  const pending = new Set<Request>()
  page.on('request', (request) => {
    if (!isIndex(request)) return
    sent.push(request)
    pending.add(request)
  })
  page.on('requestfinished', (request) => {
    if (!isIndex(request)) return
    answered.push(request)
    pending.delete(request)
  })
  page.on('requestfailed', (request) => pending.delete(request))
  await page.goto('/')

  // Every list the dropdown shows, in order. A string, because the e2e code
  // is type-checked without the DOM library.
  await page.evaluate(`(() => {
    const lists = (window.__lists = [])
    const read = () =>
      [...document.querySelectorAll('[data-testid$="-suggestion"]')]
        .map((row) => row.textContent.replace(/\\s+/g, ' ').trim())
        .join(' | ')
    new MutationObserver(() => {
      const list = read()
      if (list !== lists[lists.length - 1]) lists.push(list)
    }).observe(document.body, { subtree: true, childList: true, characterData: true })
  })()`)

  const input = searchInput(page)
  const suggestions = page.locator('[data-testid$="-suggestion"]')
  const text = 'Vacone, via san giovanni 1'
  await input.pressSequentially(text.slice(0, -1), { delay: 60 })
  await expect(suggestions.first()).toBeVisible()
  await input.pressSequentially(text.slice(-1))

  const expected = ['1', '10', '11', '12', '13', '14', '15', '16', '17', '18'].map(
    (number) => `VIA SAN GIOVANNI ${number}, Vacone`,
  )
  // Right after the last answer, and again once every slow response is in.
  await expect(suggestions).toHaveText(expected)
  await expect.poll(() => pending.size).toBe(0)
  await expect(suggestions).toHaveText(expected)

  // Some response did come back after one sent later.
  const reversed = sent.some((earlier, i) =>
    sent.slice(i + 1).some((later) => answered.indexOf(earlier) > answered.indexOf(later)),
  )
  expect(reversed).toBe(true)
  // Once the list for the whole text is shown, the dropdown never shows another.
  const lists = await page.evaluate<string[]>('window.__lists')
  const final = expected.join(' | ')
  expect(lists).toContain(final)
  expect(lists.slice(lists.indexOf(final))).toEqual([final])
})
