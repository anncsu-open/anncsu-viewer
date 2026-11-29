# @anncsu-open/geocoder

A geocoder for Italian addresses that runs in the browser and needs no server. It reads static Parquet files published with the ANNCSU catalog, fetching only the byte ranges a search needs with HTTP range requests. The package is private and not published yet; the viewer will adopt it in a later phase.

It depends on hyparquet and fzstd only, with no framework code. It is built with `tsc` to ES modules, and the built files load in plain Node as well as in a bundler.

## Entry points

There are three, so that a page that only needs comuni does not load the address code.

```ts
// @anncsu-open/geocoder/gazetteer: comuni on their own
import { openGazetteer } from '@anncsu-open/geocoder/gazetteer'

const comuni = await openGazetteer({ url: 'https://example.org/gazetteer/collection.json' })
await comuni.search('vac', { limit: 10, signal })   // Place[]
await comuni.get('057072')                          // Place | undefined
```

```ts
// @anncsu-open/geocoder/addresses: streets and house numbers in a comune whose code you know
import { openAddresses } from '@anncsu-open/geocoder/addresses'

const indirizzi = await openAddresses({ url: 'https://example.org/indirizzi-index/collection.json' })
await indirizzi.streets('057072', 'san giov', { signal })       // Street[]
await indirizzi.suggest('057072', 'san giovanni 1', { signal }) // (Street | Address)[]
await indirizzi.lookup({ codiceIstat: '057072', streetId: 12345, number: 1 }) // Address[]
await indirizzi.comuni()                                        // the codici ISTAT in the index
```

```ts
// @anncsu-open/geocoder: free text that names a comune, a street and a number
import { createGeocoder } from '@anncsu-open/geocoder'

const geocoder = createGeocoder({ gazetteer: comuni, addresses: indirizzi })
await geocoder.suggest('Vacone, Via San Giovanni 1', { signal })
```

Both `open*` functions take `{ url, fetch? }`. `url` is the URL of a STAC Collection, and asset links resolve against it. `fetch` defaults to `globalThis.fetch`.

The main entry also re-exports everything from the other two. No entry exports the internal Parquet readers.

### Results

Every result has a `type`, a `label` to show, a `score` and a `rank`. `rank.matchClass` is one of `exact`, `prefix`, `wordPrefix`, `substring` and `fuzzy`. Results of one class are ordered by size, larger first: comuni by their addresses, streets by their access points, and then by the shorter name. "gen" gives Genova before Genga, and "via" in a comune gives its longest streets first.

- `Place`: `featureId`, `name`, `parentName`, `bbox` as `[xmin, ymin, xmax, ymax]`.
- `Street`: `codiceIstat`, `comune`, `streetId`, `name`, `numbers`, `numberMin`, `numberMax`, `bbox`. Two streets of one comune with the same name get a label that adds the number range.
- `Address`: `codiceIstat`, `comune`, `streetId`, `street`, `id`, `number`, `suffix`, `specificita`, `metrico`, `outOfBounds`, `point` as `[lon, lat]`, and `alternative` when the number is a neighbour of the one typed.

`suggest` shows one entry per label. With a house number it reads the numbers of at most three streets, all of the best class found: first the number typed, then the longer numbers that start with it, then the nearest numbers of a street that lacks it. The numbers of a street found by a typo come after all others. `lookup` returns every access point that matches, and takes a `streetId` or a street name.

A street or address that `geocoder.suggest` finds through a comune named in the text also carries `comuneMatch`, the rank of the comune part of the text. The comune part is split from the rest at a comma, or after the comune name when a street type follows ("Vacone via San Giovanni"). The comune can also come last: "Via Roma 15, Vacone", or with no comma "Via Tuscolana 34 Roma" once the comune's whole name is typed. A street type and one word stay a street, so "Via Roma" is not read as the comune of Roma. When the name matches several comuni (Castro), each gives its own entries, at most three comuni, and the number typed comes first in all of them before any longer number.

## Data it expects

Two STAC collections, built by `scripts/build_geocoding_index.py` and published in the catalog:

- `gazetteer`, the comuni, with the asset role `gazetteer-index` and, optionally, a `prominent` asset that holds the larger comuni. It follows the stac-gazetteer extension.
- `indirizzi-index`, the streets and access points, with the roles `address-streets` and `address-points`. It follows the draft extension `geocoding/address-index/v0.1.0` of this repository.

The Parquet files must be compressed with zstd, as `build_geocoding_index.py` writes them, or with snappy, or not at all. The reader decodes zstd with fzstd and hyparquet reads snappy and uncompressed pages itself. Pages in gzip, brotli or lz4 are not decoded, and reading them fails. Their decoders are left out because a browser would download them with every page that uses the package, and the brotli one alone is larger than the rest of the package.

The reader takes sizes and footer lengths from the collection (`file:size`, `gazetteer:footer_metadata_bytes`, `address_index:footer_metadata_bytes`), so reading a footer takes one exact range request. A gazetteer asset under 5 MiB is loaded whole. A larger one is searched by prefix over the row-group statistics of `name_norm`, and fuzzy matching then works only over a `prominent` asset. Fetched row groups stay in memory per asset, so a later keystroke for the same street, or for the street list of the comune, makes no request. A street not read before costs one round of page reads, described below.

The access points of a street are read page by page, through the page index of the access-points file. Once the streets of a comune are in memory, the package fetches in the background the footer of that file and the page index (column indexes and offset indexes) of the comune's row groups, two requests after the footer. A street chosen afterwards costs one round of requests, for its data pages and their dictionary pages. With the 16 KB pages that `build_geocoding_index.py` writes, that is 16 requests and 66 KB for a street of Vacone, and 48 requests and 150 KB for VIA APPIA NUOVA in Roma. The requests go out together, which suits HTTP/2 and HTTP/3. The default data host, the r2.dev URL in `src/config.ts`, negotiates HTTP/1.1, where a browser sends six at a time: on the spike's link model (100 ms a round trip, 4 Mbit/s) a street of Vacone then waits 0.41 s instead of 0.23 s and one of Roma 0.93 s to 1.00 s instead of 0.33 s to 0.40 s. A custom domain in front of the bucket would give HTTP/2 and HTTP/3. See `docs/geocoding-index-measurements.md`. The access points of every street read stay in memory. A file without a page index still reads correctly, as whole column chunks of the row groups that can hold the street, only more slowly.

Text is folded as in `geocoding/normalization-vectors.json`, the vectors the Python builder is tested against. Typed text first maps the typographic apostrophe to a plain one, and ß to ss, since ANNCSU spells German street names with SS (STRASSE). The folding of the index itself keeps ß, as the vectors say.

## Typing errors

Matching is tolerant of typing errors on data already in memory, so corrections cost no request.

- Comuni: when exact, prefix and substring matching find nothing, names are compared with Jaro-Winkler and kept at 0.90 or more. "vacnoe" finds Vacone.
- Streets: word by word with the Damerau-Levenshtein distance, where a swap of two adjacent letters counts as one error. A word of up to 3 letters allows no error, 4 to 7 letters allow one, 8 or more allow two. The last word, the one still being typed, is compared as a prefix. The street type (VIA, VIALE, PIAZZA) is checked against its closed list with one error at any length, so "vai roma" finds VIA ROMA. Typos are tried only when the other classes found fewer streets than the limit, and for a house number only when no street matched otherwise.
- House numbers are never corrected, since "51" for "15" is usually another real house number. When the typed number does not exist on the street, the results hold the street's nearest numbers with `alternative: true`.
- A corrected result has `rank.matchClass: 'fuzzy'` and ranks after the exact ones. For a corrected comune in `geocoder.suggest`, `comuneMatch.matchClass` is `'fuzzy'`, so an interface can say "Forse cercavi Vacone".

## Cancelling

Every async method takes `{ signal?: AbortSignal }`. An aborted call rejects at once with the `AbortError` it received and returns no results, so an autocomplete can abort the search of the previous keystroke and be sure that a slow answer never replaces a newer one. `geocoder.suggest` also checks the signal before and after its work, so it rejects even when the readers it was given ignore the signal.

The reads behind the calls are shared. When several calls need the same footer, row group, street pages, page index or whole gazetteer, it is fetched once and they all wait for that request, which runs with a signal of its own. Aborting one call leaves the request running for the others, so the keystroke that replaces an aborted one picks up the data already on its way, and what arrives stays in memory for the next keystroke. The request is aborted once every call waiting for it has aborted and no new call has joined it by the next task. The collection file is fetched with the caller's signal.

The background fetch of a comune's page index belongs to no call. Aborting a search, or moving to another comune, leaves it running, and a failure of it is ignored: a search that needs those bytes fetches them itself. A search that needs the page index while the background fetch is bringing it waits for that request instead of making its own.

## When the files change

Two things tell the reader that the index was replaced during the session. The total size in the `Content-Range` header of a range response can differ from the `file:size` of the collection, or a file can answer 404 or 410, as the files of an older release do once a later one is out. In both cases the package reloads the collection once, without the cache, and retries once. If the retry fails again, the call rejects. The error names the file and either the HTTP status or the two sizes.

The page index held for a comune belongs to the opened file, so a reload drops it with the rest of the cache, and a background fetch still running against the old files is aborted.

The error class is not exported from an entry. A consumer recognises it by `error.name === 'StaleIndexError'`.

## Development

Run these from the repository root:

```sh
npx vitest run --root packages/geocoder   # package tests
npm run build -w @anncsu-open/geocoder    # emit dist/
npx tsc -p packages/geocoder --noEmit     # type check
npx eslint packages/geocoder
```

`test/exports.test.ts` builds the package, loads each entry in plain Node and checks that the gazetteer entry never reaches the address code and the other way round. Relative imports in `src` carry the `.js` extension because the package is compiled with `NodeNext` module resolution. `dist/` is not committed.

The tests read the fixtures in `test/fixtures`, cut from the national file and committed, so they run without it. To rebuild them you need `data/anncsu-indirizzi.parquet` and `data/comuni.json` at the repository root:

```sh
uv run packages/geocoder/test/fixtures/make_fixtures.py
uv run scripts/check_geocoding_index.py packages/geocoder/test/fixtures/data
```

`test/fixtures/README.md` describes the three fixture sets.

`scripts/measure-street-reads.ts` measures how long a browser waits for the access points of five streets, on the published index in `data/` and on the link model of the civici spike: 100 ms to the first byte of each request, then 4 Mbit/s shared by the requests in flight. It is not part of the build:

```sh
npx jiti packages/geocoder/scripts/measure-street-reads.ts
```
