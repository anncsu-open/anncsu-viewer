# ANNCSU Viewer

A web viewer for Italian street addresses and house numbers from the [ANNCSU](https://www.anncsu.gov.it/) (Archivio Nazionale dei Numeri Civici e delle Strade Urbane). Built with Vue 3, MapLibre GL, and DuckDB WASM — all data processing happens directly in the browser with no backend required.

**Live demo:** [anncsu-open.github.io/anncsu-viewer](https://anncsu-open.github.io/anncsu-viewer/)

## Architecture

The application supports two deployment modes:

### Nazionale mode (default)

Designed to serve the entire Italian address dataset (~25M addresses).

- **Map visualization** — [PMTiles](https://protomaps.com/docs/pmtiles) vector tiles served from Cloudflare R2, loaded progressively via HTTP range requests
- **Address search** — The [`@anncsu-open/geocoder`](packages/geocoder/README.md) package reads the comuni gazetteer and the address index (streets and access points) with HTTP range requests, so the browser fetches only the parts of the Parquet files a query needs
- **Smart geocoding** — Single search field that accepts municipality names, addresses, and combined queries (e.g. "Roma, Via Appia 1"). Typos are corrected and the result is labelled "Forse cercavi"

### Comunale mode

Designed for a single municipality deployment with a small dataset.

- **Map** — The comune's GeoParquet file is read with DuckDB WASM and drawn as the map layer
- **Search** — The same package reads the comune's own address index (`indirizzi-index/`). Typing a street name lists the streets, and choosing one lists its house numbers
- **Simpler UX** — Direct address search without municipality selection

## Data pipeline

The dataset is downloaded from the [ANNCSU open data portal](https://anncsu.open.agenziaentrate.gov.it/) and converted through a Python pipeline:

```
CSV (zip) → DuckDB → GeoParquet → PMTiles + H3 tiles
```

Scripts are self-contained with [PEP 723](https://peps.python.org/pep-0723/) inline dependencies, runnable via [uv](https://docs.astral.sh/uv/):

```shell
uv run scripts/update_data.py        # Download, convert, and partition data
uv run scripts/generate_comuni.py    # Generate ISTAT municipality lookup
uv run scripts/generate_comuni_h3.py # Map municipalities to H3 cells
```

Data files are hosted on **Cloudflare R2** for public access with CORS and range request support. A [GitHub Action](.github/workflows/update-data.yml) runs weekly to check for updates and upload new data.

See [`scripts/DESIGN.md`](scripts/DESIGN.md) for detailed pipeline documentation.

The published data is described by a [Portolan](https://github.com/portolan-sdi/portolan-spec) catalog — STAC metadata covering the columns, the file layout, and the map styles. Browse the live catalog in the [Portolan Browser](https://browser.portolan-sdi.org/#/external/pub-1e760dc850cb4a5aa5f8afb77713f8cd.r2.dev/catalog.json). See [`CATALOG.md`](CATALOG.md) to use or maintain it, and [`docs/how-to-portolan.md`](docs/how-to-portolan.md) for the design decisions behind it.

Every monthly release is archived too: the portal keeps only the latest download, so each month's ZIP and a lossless Parquet copy of its CSV are published under `rilasci/` and described as a versioned collection. See [`docs/how-releases-are-handled.md`](docs/how-releases-are-handled.md).

## Quick start

```shell
npm install
npm run dev
```

## Configuration

The application is configurable via Vite environment variables in a `.env` file:

| Variable | Description | Default |
|---|---|---|
| `VITE_COMUNE_NAME` | Municipality name displayed in header and info panel | `del territorio nazionale` |
| `VITE_DATA_BASE_URL` | Base URL for data files (R2 bucket or local) | `https://pub-1e760dc850cb4a5aa5f8afb77713f8cd.r2.dev` |
| `VITE_APP_MODE` | `nazionale` (PMTiles and the national index) or `comunale` (the comune's GeoParquet and index) | `nazionale` |
| `VITE_LOGO_URL` | Absolute URL of the header logo, shown 40px high on the blue header | The viewer's own logo |
| `VITE_ISTITUZIONALE` | `true` hides the line "Non è un sito istituzionale · gestito da …" at the bottom of the panel. Set it only when the site belongs to the administration that publishes it; any other value keeps the line | not set |
| `VITE_GESTORE` | Who runs the site, named in that line | `anncsu-open` |

Example for a municipality publishing its own viewer:

```shell
VITE_COMUNE_NAME=del Comune di Vacone
VITE_DATA_BASE_URL=https://your-r2-bucket.r2.dev
VITE_APP_MODE=comunale
VITE_LOGO_URL=https://www.comune.example.it/stemma.svg
VITE_ISTITUZIONALE=true
```

A municipal deployment publishes the address index next to `anncsu-indirizzi.parquet`. `comuni.json` comes from `uv run scripts/generate_comuni.py`, which writes `data/comuni.json`. Build the index from the comune's file with `--collection`, which also writes the `collection.json` the viewer requests:

```shell
uv run scripts/build_geocoding_index.py --input anncsu-indirizzi.parquet --comuni data/comuni.json --out out --collection --release 2026-11-28
```

Only `out/indirizzi-index/` is needed in municipal mode. Upload the whole folder (`collection.json`, `index.json` and the release folder `2026-11-28/`) to the same place as `anncsu-indirizzi.parquet`. The viewer reads `<VITE_DATA_BASE_URL>/indirizzi-index/collection.json`; in national mode it also reads `<VITE_DATA_BASE_URL>/gazetteer/collection.json`, which the national pipeline builds with `scripts/build_catalog.py`.

Without `VITE_ISTITUZIONALE`, someone other than the municipality who publishes the same data sets `VITE_GESTORE` to their own name instead.

## Tech stack

- **Frontend** — [Vue 3](https://vuejs.org/) + [Pinia](https://pinia.vuejs.org/) + [Tailwind CSS](https://tailwindcss.com/)
- **Map** — [MapLibre GL JS](https://maplibre.org/) + [PMTiles](https://protomaps.com/docs/pmtiles)
- **Search** — [`@anncsu-open/geocoder`](packages/geocoder/README.md), which reads the Parquet index files over HTTP range requests
- **Data** — [DuckDB WASM](https://duckdb.org/) + [GeoParquet](https://geoparquet.org/), used for the municipal map layer
- **Data pipeline** — Python + [DuckDB](https://duckdb.org/) + [geoparquet-io](https://github.com/geoparquet/geoparquet-io) (H3 partitioning, PMTiles via [tippecanoe](https://github.com/felt/tippecanoe))
- **Hosting** — GitHub Pages (app) + Cloudflare R2 (data)
- **Design** — [Design System Italia](https://designers.italia.it/) (colors, Titillium Web font)

## Tests

```shell
npx vitest run
```

The end-to-end tests drive the production build of both modes in Chromium
with [Playwright](https://playwright.dev/). Each mode is built into
`dist-e2e/` and served with test data instead of the bucket. The searches
read the geocoder package's test index from `packages/geocoder/test/fixtures`
(several comuni in national mode, Vacone alone in municipal mode), and the
municipal map layer reads Vacone's addresses from `e2e/fixtures/data`. DuckDB
still downloads its extensions from extensions.duckdb.org, so the tests need
a network connection.

```shell
npx playwright install chromium   # once
npm run test:e2e
```

To rebuild the map layer's file from the published catalog:

```shell
uv run e2e/fixtures/make_fixtures.py
```

## License

MIT — see [LICENSE](LICENSE).

## Credits

This project is derived from [overture-duckdb-wasm](https://github.com/fgravin/overture-duckdb-wasm) by Florent Gravin, released under the MIT license.

Developed by [Geobeyond Srl](https://geobeyond.it/) within the PNRR Misura 1.3.1 programme for ANNCSU digitalization.
