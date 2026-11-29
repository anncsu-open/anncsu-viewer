<script setup lang="ts">
import { ref, reactive, computed, onMounted, nextTick } from 'vue'
import { useAppStore, type Bbox } from '@/store/app.store.ts'
import type { Address, InComune, Place, Street, Suggestion } from '@anncsu-open/geocoder'
import type { Addresses } from '@anncsu-open/geocoder/addresses'
import { anncsuAddressesQuery } from '@/services/queries.ts'
import { getGeocoder, getMunicipalAddresses } from '@/services/geocoder.ts'
import { useSearch } from '@/composables/useSearch.ts'
import { appConfig } from '@/config'

const store = useAppStore()

const dataBase =
  import.meta.env.MODE === 'production'
    ? appConfig.dataBaseUrl
    : 'http://localhost:5173/data'

const addressesParquet = `read_parquet('${dataBase}/anncsu-indirizzi.parquet')`

const unifiedInputRef = ref<HTMLInputElement | null>(null)
const inputFocused = ref(false)

// Search state, shared by both modes
interface ComuneChip {
  nome: string
  codiceIstat: string
  /** Where clearing the field takes the map; null until it is known. */
  bbox: Bbox | null
}

/** The first street of a combined search, shown with a preview of its numbers. */
interface StreetPreview {
  type: 'preview'
  street: Street & InComune
  entries: Address[]
}

/** How many numbers of a chosen street were left out of the list. */
interface MoreNumbers {
  type: 'more'
  count: number
}

type Row = Suggestion | Street | Address | StreetPreview | MoreNumbers

const PREVIEW_NUMBERS = 3
// A long street has thousands of numbers; typing a digit narrows them.
const MAX_NUMBERS = 50

const unifiedSearch = ref('')
const selectedComune = ref<ComuneChip | null>(null)
const listOpen = ref(false)
// The street whose numbers are listed while the field holds its name and the
// trailing space; typing anything else searches the text as usual.
let chosenStreet: Street | null = null

const {
  results: rows,
  loading: searchLoading,
  error: searchError,
  search,
  cancel,
} = useSearch<Row>(runSearch)

const showSuggestions = computed(
  () =>
    listOpen.value &&
    (rows.value.length > 0 || searchLoading.value || searchError.value !== null),
)

// The comune and the street are read before the first await, so each search
// answers for the state of the keystroke that started it.
async function runSearch(text: string, signal: AbortSignal): Promise<Row[]> {
  if (!appConfig.isNazionale) return runMunicipalSearch(text, signal)
  const comune = selectedComune.value
  const street = chosenStreet
  const { geocoder, addresses } = await getGeocoder()
  signal.throwIfAborted()

  if (street && text === streetFieldText(street)) {
    return listNumbers(addresses, street, signal)
  }
  if (comune) return addresses.suggest(comune.codiceIstat, text, { signal })

  const found = await geocoder.suggest(text, { signal })
  const [first, ...rest] = found
  if (first?.type !== 'street') return found
  // The block shows as soon as the streets are known. Its numbers fill in
  // when the lookup returns, unless a newer search has replaced this one.
  const preview = reactive<StreetPreview>({ type: 'preview', street: first, entries: [] })
  addresses
    .lookup({ codiceIstat: first.codiceIstat, streetId: first.streetId }, { signal })
    .then((numbers) => {
      if (!signal.aborted) preview.entries = onePerLabel(numbers).slice(0, PREVIEW_NUMBERS)
    })
    // Without its preview the block still offers the street.
    .catch(() => {})
  return [preview, ...rest]
}

// Inside the one comune of a municipal index the flow is the same as with a
// chip in national mode: streets first, then the numbers of the chosen one.
async function runMunicipalSearch(text: string, signal: AbortSignal): Promise<Row[]> {
  const street = chosenStreet
  const { addresses, codiceIstat } = await getMunicipalAddresses()
  signal.throwIfAborted()
  if (street && text === streetFieldText(street)) return listNumbers(addresses, street, signal)
  return addresses.suggest(codiceIstat, text, { signal })
}

async function listNumbers(
  addresses: Addresses,
  street: Street,
  signal: AbortSignal,
): Promise<Row[]> {
  const found = await addresses.lookup(
    { codiceIstat: street.codiceIstat, streetId: street.streetId },
    { signal },
  )
  const numbers = onePerLabel([...found].sort(byNumber))
  if (numbers.length <= MAX_NUMBERS) return numbers
  const more: MoreNumbers = { type: 'more', count: numbers.length - MAX_NUMBERS }
  return [...numbers.slice(0, MAX_NUMBERS), more]
}

// Number first, then the plain one before its suffixed forms (2, 2/A, 2/B),
// then black before red. Kilometre marks have no number and come last.
function byNumber(a: Address, b: Address): number {
  if (a.number === null || b.number === null) {
    if (a.number !== b.number) return a.number === null ? 1 : -1
    return (a.metrico ?? '').localeCompare(b.metrico ?? '', 'it', { numeric: true })
  }
  if (a.number !== b.number) return a.number - b.number
  const sa = a.suffix?.trim() ?? ''
  const sb = b.suffix?.trim() ?? ''
  if (sa !== sb) {
    if (!sa || !sb) return sa ? 1 : -1
    return sa.localeCompare(sb, 'it', { numeric: true })
  }
  return Number(isRed(a)) - Number(isRed(b))
}

function isRed(address: Address): boolean {
  return ['R', 'ROSSO'].includes(address.specificita?.trim().toUpperCase() ?? '')
}

// lookup returns every access point, and two of them can share a label.
function onePerLabel(found: Address[]): Address[] {
  const seen = new Set<string>()
  return found.filter((address) => !seen.has(address.label) && seen.add(address.label))
}

// What a chosen result writes into the field, which is also the next query.
// It is built from the result's fields and never from its label: a label can
// carry the range that tells two streets of one name apart, " (1–22)", and a
// combined result's label ends with its comune. "Forse cercavi" is drawn
// beside the label and is never part of it. The number follows the package's
// labels: "12", "12/A", "10 rosso", "km 8346".
function streetFieldText(street: Street): string {
  return `${street.name} `
}

function addressFieldText(address: Address): string {
  const suffix = address.suffix?.trim()
  const red = isRed(address)
  const where =
    address.number !== null
      ? `${address.number}${suffix ? `/${suffix}` : ''}${red ? ' rosso' : ''}`
      : address.metrico !== null
        ? `km ${address.metrico}`
        : ''
  return where ? `${address.street} ${where}` : address.street
}

// The name typed had a typo, in the result itself or in the comune named with it.
function isCorrected(result: Suggestion | Street | Address): boolean {
  return (
    result.rank.matchClass === 'fuzzy' ||
    ('comuneMatch' in result && result.comuneMatch.matchClass === 'fuzzy')
  )
}

function onUnifiedInput(event: Event) {
  unifiedSearch.value = (event.target as HTMLInputElement).value
  listOpen.value = true
  // In the same handler and with no debounce: see useSearch.
  search(unifiedSearch.value.trim() ? unifiedSearch.value : '')
}

// The rows found before belong to another comune, or to none, so they go.
function setComune(nome: string, codiceIstat: string, bbox: Bbox | null) {
  selectedComune.value = { nome, codiceIstat, bbox }
  search('')
}

// A street or address of geocoder.suggest carries comuneMatch and the comune
// the text named, which becomes the chip before the selection is applied.
function isCombined<T extends Street | Address>(result: T): result is T & InComune {
  return 'comuneMatch' in result
}

// The result does not carry the comune's bbox: the gazetteer gives it.
function setComuneOf(result: (Street | Address) & InComune) {
  const code = result.codiceIstat
  setComune(result.comune, code, null)
  getGeocoder()
    .then(({ gazetteer }) => gazetteer.get(code))
    .then((place) => {
      const chip = selectedComune.value
      if (place && chip?.codiceIstat === code) chip.bbox = [...place.bbox] as Bbox
    })
    // Without the bbox, clearing the field shows Italy as before.
    .catch(() => {})
}

function choosePlace(place: Place) {
  cancelBlur()
  setComune(place.name, place.featureId, [...place.bbox] as Bbox)
  store.setSelectedBbox([...place.bbox] as Bbox)
  chosenStreet = null
  unifiedSearch.value = ''
  nextTick(() => unifiedInputRef.value?.focus())
}

function chooseStreet(street: Street) {
  cancelBlur()
  if (isCombined(street)) setComuneOf(street)
  chosenStreet = street
  unifiedSearch.value = streetFieldText(street)
  listOpen.value = true
  store.setSelectedBbox([...street.bbox] as Bbox)
  // The street rows are of no use now: drop them so the loading line shows.
  rows.value = []
  search(unifiedSearch.value)
  nextTick(() => unifiedInputRef.value?.focus())
}

function chooseAddress(address: Address) {
  if (isCombined(address)) setComuneOf(address)
  chosenStreet = null
  unifiedSearch.value = addressFieldText(address)
  listOpen.value = false
  cancel()
  store.setSelectedCoordinates([...address.point] as [number, number])
}

function chooseResult(result: Street | Address) {
  if (result.type === 'street') chooseStreet(result)
  else chooseAddress(result)
}

function clearField() {
  chosenStreet = null
  unifiedSearch.value = ''
  listOpen.value = false
  search('')
  store.setSelectedCoordinates(null)
  store.setSelectedBbox(null)
}

function clearComune() {
  selectedComune.value = null
  clearField()
  store.triggerResetView()
}

// With a comune chosen, clearing empties the field, keeps the comune and
// shows it on the map, or Italy while its bbox is not known.
function clearAll() {
  const comune = selectedComune.value
  if (!comune) {
    clearComune()
    return
  }
  clearField()
  if (comune.bbox) store.setSelectedBbox([...comune.bbox] as Bbox)
  else store.triggerResetView()
}

// The one query of the municipal map layer. It is built from the configured
// data URL alone: nothing typed or chosen is put into SQL.
const layerQuery = anncsuAddressesQuery.replace(
  'FROM addresses',
  `FROM ${addressesParquet} as addresses`,
)

onMounted(() => {
  if (appConfig.isNazionale) {
    store.setQueryLoading(false)
    return
  }
  // The map draws the layer and clears the loading flag. The search never
  // touches the query, so a failed address index leaves the layer working.
  store.setQueryLoading(true)
  store.setQuery(layerQuery)
})

let blurTimeout: number | null = null

function onFocus() {
  inputFocused.value = true
  listOpen.value = true
  // Loads the package and opens the collections while the user starts
  // typing. A failed open is not cached: the first search tries again and
  // shows the error.
  const opened = appConfig.isNazionale ? getGeocoder() : getMunicipalAddresses()
  opened.catch(() => {})
}

function onBlur() {
  inputFocused.value = false
  blurTimeout = window.setTimeout(() => {
    listOpen.value = false
    blurTimeout = null
  }, 200)
}

function cancelBlur() {
  if (blurTimeout !== null) {
    window.clearTimeout(blurTimeout)
    blurTimeout = null
  }
}

// The same field, rows and choices as national mode, without the chip: the
// comune is fixed. Clearing shows the whole layer again.
function onClear() {
  clearField()
  store.triggerResetView()
}
</script>

<template>
  <div class="absolute left-1/2 top-4 z-20 w-[calc(100%-2rem)] max-w-[28rem] -translate-x-1/2 transform">
    <div class="relative flex flex-col gap-1 rounded bg-white p-4 shadow-lg ring-1 ring-gray-200">
      <!-- Nazionale mode: unified search -->
      <template v-if="appConfig.isNazionale">
        <label class="mb-1 text-xs font-semibold uppercase tracking-wide text-primary">
          Cerca comune e indirizzo
        </label>

        <!-- Comune chip -->
        <div
          v-if="selectedComune"
          data-testid="comune-chip"
          class="mb-1 flex items-center gap-1 rounded-full bg-primary/10 px-3 py-1 text-sm text-primary"
        >
          <svg class="h-4 w-4 flex-shrink-0" fill="currentColor" viewBox="0 0 20 20">
            <path fill-rule="evenodd" d="M4 4a2 2 0 012-2h8a2 2 0 012 2v12a1 1 0 01-1 1H5a1 1 0 01-1-1V4zm3 1h2v2H7V5zm2 4H7v2h2V9zm2-4h2v2h-2V5zm2 4h-2v2h2V9z" clip-rule="evenodd" />
          </svg>
          <span class="font-semibold">{{ selectedComune.nome }}</span>
          <button
            data-testid="comune-chip-close"
            @click="clearComune"
            class="ml-1 flex min-h-6 min-w-6 items-center justify-center rounded-full transition-colors hover:bg-primary/20"
            title="Rimuovi comune"
          >
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" class="h-3.5 w-3.5">
              <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div class="relative">
          <svg
            xmlns="http://www.w3.org/2000/svg"
            fill="none"
            viewBox="0 0 24 24"
            stroke-width="2"
            stroke="currentColor"
            class="absolute left-3 top-1/2 h-5 w-5 -translate-y-1/2 text-secondary"
          >
            <path stroke-linecap="round" stroke-linejoin="round" d="M21 21l-5.197-5.197m0 0A7.5 7.5 0 105.196 5.196a7.5 7.5 0 0010.607 10.607z" />
          </svg>
          <input
            ref="unifiedInputRef"
            data-testid="unified-search-input"
            type="text"
            :value="unifiedSearch"
            @input="onUnifiedInput"
            @focus="onFocus"
            @blur="onBlur"
            :placeholder="selectedComune ? 'es. VIA ROMA 15' : 'es. Vacone o Vacone Via Roma 15'"
            class="w-full rounded-none border-0 border-b border-input bg-white py-3 pl-10 pr-10 text-sm transition-colors placeholder:text-secondary focus:border-primary focus:shadow-[inset_0_-1px_0_var(--color-primary)] focus:outline-none"
          />
          <button
            v-if="unifiedSearch || selectedComune"
            data-testid="clear-search"
            @click="clearAll"
            class="absolute right-2 top-1/2 flex min-h-6 min-w-6 -translate-y-1/2 items-center justify-center text-secondary transition-colors hover:text-primary"
            title="Cancella ricerca"
          >
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" class="h-5 w-5">
              <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>

          <!-- Suggestions dropdown -->
          <div
            v-if="showSuggestions"
            class="absolute top-full z-10 mt-1 max-h-60 w-full overflow-y-auto rounded bg-white shadow-lg ring-1 ring-gray-200"
          >
            <div
              v-if="searchError"
              data-testid="search-error"
              class="border-b border-gray-100 px-4 py-3 text-sm text-secondary last:border-b-0"
            >
              {{ searchError }}
            </div>
            <div
              v-if="searchLoading && rows.length === 0"
              data-testid="search-loading"
              class="px-4 py-3 text-sm italic text-secondary"
            >
              caricamento...
            </div>

            <template v-for="(row, index) in rows" :key="index">
              <!-- Combined suggestion with a preview of the street's numbers -->
              <div
                v-if="row.type === 'preview'"
                data-testid="combined-suggestion"
                @click="chooseStreet(row.street)"
                class="cursor-pointer border-b border-gray-100 px-4 py-3 text-sm transition-colors hover:bg-primary/10"
              >
                <div class="flex items-center gap-2">
                  <svg class="h-4 w-4 flex-shrink-0 text-primary" fill="currentColor" viewBox="0 0 20 20">
                    <path fill-rule="evenodd" d="M4 4a2 2 0 012-2h8a2 2 0 012 2v12a1 1 0 01-1 1H5a1 1 0 01-1-1V4zm3 1h2v2H7V5zm2 4H7v2h2V9zm2-4h2v2h-2V5zm2 4h-2v2h2V9z" clip-rule="evenodd" />
                  </svg>
                  <span v-if="isCorrected(row.street)" class="text-xs text-secondary">Forse cercavi</span>
                  <span class="font-semibold text-primary">{{ row.street.comune }}</span>
                  <span class="text-secondary">→</span>
                  <span>{{ row.street.name }}</span>
                </div>
                <!-- Address previews -->
                <div v-if="row.entries.length > 0" class="ml-6 mt-1.5 space-y-0.5">
                  <div
                    v-for="entry in row.entries"
                    :key="entry.id"
                    data-testid="address-preview"
                    class="flex items-center gap-1.5 text-xs text-secondary"
                  >
                    <svg class="h-3 w-3 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor">
                      <path stroke-linecap="round" stroke-linejoin="round" d="M15 10.5a3 3 0 11-6 0 3 3 0 016 0z" />
                      <path stroke-linecap="round" stroke-linejoin="round" d="M19.5 10.5c0 7.142-7.5 11.25-7.5 11.25S4.5 17.642 4.5 10.5a7.5 7.5 0 1115 0z" />
                    </svg>
                    {{ entry.label }}
                    <span v-if="entry.outOfBounds">posizione fuori dal comune</span>
                  </div>
                  <div
                    v-if="row.street.numbers > row.entries.length"
                    data-testid="more-results"
                    class="ml-4.5 text-xs italic text-secondary"
                  >
                    ... e altri {{ row.street.numbers - row.entries.length }} risultati
                  </div>
                </div>
              </div>

              <!-- Comune suggestion -->
              <div
                v-else-if="row.type === 'place'"
                data-testid="comune-suggestion"
                @click="choosePlace(row)"
                class="flex cursor-pointer items-center gap-2 border-b border-gray-100 px-4 py-3 text-sm transition-colors last:border-b-0 hover:bg-primary/10 hover:text-primary"
              >
                <svg class="h-4 w-4 flex-shrink-0 text-primary" fill="currentColor" viewBox="0 0 20 20">
                  <path fill-rule="evenodd" d="M4 4a2 2 0 012-2h8a2 2 0 012 2v12a1 1 0 01-1 1H5a1 1 0 01-1-1V4zm3 1h2v2H7V5zm2 4H7v2h2V9zm2-4h2v2h-2V5zm2 4h-2v2h2V9z" clip-rule="evenodd" />
                </svg>
                <span v-if="isCorrected(row)" class="text-xs text-secondary">Forse cercavi</span>
                {{ row.label }}
              </div>

              <!-- The numbers of a chosen street left out of the list -->
              <div
                v-else-if="row.type === 'more'"
                data-testid="more-numbers"
                class="px-4 py-3 text-xs italic text-secondary"
              >
                ... e altri {{ row.count }} risultati
              </div>

              <!-- Street or address suggestion -->
              <div
                v-else
                data-testid="address-suggestion"
                @click="chooseResult(row)"
                class="flex cursor-pointer items-center gap-2 border-b border-gray-100 px-4 py-3 text-sm transition-colors last:border-b-0 hover:bg-primary/10 hover:text-primary"
              >
                <svg class="h-4 w-4 flex-shrink-0 text-secondary" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M15 10.5a3 3 0 11-6 0 3 3 0 016 0z" />
                  <path stroke-linecap="round" stroke-linejoin="round" d="M19.5 10.5c0 7.142-7.5 11.25-7.5 11.25S4.5 17.642 4.5 10.5a7.5 7.5 0 1115 0z" />
                </svg>
                <span v-if="isCorrected(row)" class="text-xs text-secondary">Forse cercavi</span>
                {{ row.label }}
                <span v-if="row.type === 'address' && row.outOfBounds" class="text-xs text-secondary">
                  posizione fuori dal comune
                </span>
              </div>
            </template>
          </div>
        </div>
      </template>

      <!-- Comunale mode: address search only -->
      <template v-else>
        <label for="search-address" class="mb-1 text-xs font-semibold uppercase tracking-wide text-primary">
          Cerca indirizzo
        </label>
        <div class="relative">
          <svg
            xmlns="http://www.w3.org/2000/svg"
            fill="none"
            viewBox="0 0 24 24"
            stroke-width="2"
            stroke="currentColor"
            class="absolute left-3 top-1/2 h-5 w-5 -translate-y-1/2 text-secondary"
          >
            <path stroke-linecap="round" stroke-linejoin="round" d="M21 21l-5.197-5.197m0 0A7.5 7.5 0 105.196 5.196a7.5 7.5 0 0010.607 10.607z" />
          </svg>
          <input
            id="search-address"
            ref="unifiedInputRef"
            data-testid="address-input"
            type="text"
            :value="unifiedSearch"
            @input="onUnifiedInput"
            @focus="onFocus"
            @blur="onBlur"
            placeholder="es. VIA ROMA 15"
            class="w-full rounded-none border-0 border-b border-input bg-white py-3 pl-10 pr-10 text-sm transition-colors placeholder:text-secondary focus:border-primary focus:shadow-[inset_0_-1px_0_var(--color-primary)] focus:outline-none"
          />
          <button
            v-if="unifiedSearch"
            @click="onClear"
            class="absolute right-2 top-1/2 flex min-h-6 min-w-6 -translate-y-1/2 items-center justify-center text-secondary transition-colors hover:text-primary"
            title="Cancella ricerca"
          >
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" class="h-5 w-5">
              <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>
        <!-- Streets, then the numbers of the chosen one (comunale mode) -->
        <div
          v-if="showSuggestions"
          class="absolute top-full z-10 mt-1 max-h-60 w-full overflow-y-auto rounded bg-white shadow-lg ring-1 ring-gray-200"
        >
          <div
            v-if="searchError"
            data-testid="search-error"
            class="border-b border-gray-100 px-4 py-3 text-sm text-secondary last:border-b-0"
          >
            {{ searchError }}
          </div>
          <div
            v-if="searchLoading && rows.length === 0"
            data-testid="search-loading"
            class="px-4 py-3 text-sm italic text-secondary"
          >
            caricamento...
          </div>
          <template v-for="(row, index) in rows" :key="index">
            <div
              v-if="row.type === 'more'"
              data-testid="more-numbers"
              class="px-4 py-3 text-xs italic text-secondary"
            >
              ... e altri {{ row.count }} risultati
            </div>
            <div
              v-else-if="row.type === 'street' || row.type === 'address'"
              data-testid="address-suggestion"
              @click="chooseResult(row)"
              class="cursor-pointer border-b border-gray-100 px-4 py-3 text-sm transition-colors last:border-b-0 hover:bg-primary/10 hover:text-primary"
            >
              <span v-if="isCorrected(row)" class="mr-1 text-xs text-secondary">Forse cercavi</span>
              {{ row.label }}
              <span v-if="row.type === 'address' && row.outOfBounds" class="text-xs text-secondary">
                posizione fuori dal comune
              </span>
            </div>
          </template>
        </div>
      </template>
    </div>
  </div>
</template>
