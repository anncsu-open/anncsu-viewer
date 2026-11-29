# Geocoding index: measurements

What a browser downloads to search the geocoding index, measured on the
2026-11-02 ANNCSU release (20,728,959 access points, 781,923 streets, 5,502
comuni). The first four sections are the phase 1 measurements, taken from the
Parquet footers as a range-reading client plans its requests, on the file as
it was first built (406 MiB, access-point groups of two data pages per
column). They record why the row groups have the sizes they have. Phase 4, at
the end, covers the layout the file has now and what a street costs with it.
The phase 1 numbers come from `scripts/measure_geocoding_index.py`; the phase 4
numbers come from `packages/geocoder/scripts/measure-street-reads.ts`, described
in that section. The phase 1 script is run as:

```bash
uv run scripts/measure_geocoding_index.py data/gazetteer/2026-11-02/comuni.parquet \
  data/indirizzi-index/2026-11-02/vie.parquet data/indirizzi-index/2026-11-02/civici.parquet
```

For each comune, the script takes the row groups of its streets (by the
statistics of `codice_istat`), then its longest street and the row groups of
that street's access points (by the statistics of `codice_istat` and
`street_id`). Adjacent row groups count as one request. "First address" adds
everything a client with an empty cache fetches: the whole gazetteer, the
footer of each file, the streets of the comune and the access points of the
street.

## Files

| File | Rows | Row groups | Footer | Size |
|---|---|---|---|---|
| `gazetteer/2026-11-02/comuni.parquet` | 5,821 (5,502 comuni and 319 alternate spellings) | 2 of 4096 | 5 KiB | 341 KiB |
| `indirizzi-index/2026-11-02/vie.parquet` | 786,969 (781,923 streets and 5,046 other-language names) | 193 of 4096 | 325 KiB | 41 MiB |
| `indirizzi-index/2026-11-02/civici.parquet` | 20,728,959 | 633 of 32768 | 744 KiB | 317 MiB |

The sizes are those of the current file, written with the page layout of
phase 4. The first build gave 757 KiB and 406 MiB for `civici.parquet`, and
the phase 1 sections below use those figures. The build takes about 20 seconds
and 2.7 GB of memory on a laptop.

## Choosing the row-group sizes

A smaller row group means less to read for one street, but a longer footer,
which a client reads before its first search. The first build used 8192 rows
per group for the access points, and its footer was 2,990 KiB, three quarters
of the cost of a first search. Six combinations were measured:

| Streets / access points per group | Footers | Vacone, first address | Median comune (018121) | Roma |
|---|---|---|---|---|
| 4096 / 8192 | 325 + 2,990 KiB | 4,032 KiB | 4,035 KiB | 5,306 KiB |
| 4096 / 16384 | 325 + 1,503 KiB | 2,720 KiB | 2,728 KiB | 4,361 KiB |
| **4096 / 32768** | 325 + 757 KiB | **2,316 KiB** | **2,343 KiB** | 4,699 KiB |
| 4096 / 65536 | 325 + 385 KiB | 2,627 KiB | 2,627 KiB | 6,312 KiB |
| 16384 / 16384 | 86 + 1,503 KiB | 3,136 KiB | 3,121 KiB | 4,800 KiB |
| 16384 / 32768 | 86 + 757 KiB | 2,732 KiB | 2,736 KiB | 5,138 KiB |

The index uses 4096 rows per street group and 32768 per access-point group.
It is the cheapest for a typical comune; Rome costs 338 KiB more than with
16384. Larger street groups shrink the street footer but make every comune
read 850 KiB of streets instead of 215 KiB.

## The chosen layout

Phase 1 figures, on the first build of `civici.parquet`. The access-point
columns here are whole row groups of 725 KB to 730 KB; phase 4 reads pages
instead.

| Comune | Streets: groups / requests / bytes | Longest street (access points) | Its access points: groups / requests / bytes | First address |
|---|---|---|---|---|
| Vacone (057072) | 1 / 1 / 215 KiB | 468306 (79) | 1 / 1 / 678 KiB | 2,316 KiB |
| Median comune (018121) | 1 / 1 / 215 KiB | 729628 (305) | 1 / 1 / 704 KiB | 2,343 KiB |
| Roma (058091) | 5 / 1 / 1,132 KiB | 909003 (1,938) | 3 / 3 / 2,143 KiB | 4,699 KiB |

In phase 1 a client kept the footers and the comune's streets after the first
search, and read one access-point group, under 700 KiB, for another street of
the same comune. Phase 4 replaces that read with page reads.

### Against the targets of the design

- The gazetteer is under 500 KiB: met, 341 KiB, loaded whole.
- A comune's streets in at most two requests: met, one request even for Rome.
- One street's access points in one row group: met for Vacone and the median
  comune, not for Rome's longest street, which takes three groups in three
  requests. The street's rows span at most two adjacent groups. The third is a
  group that straddles the boundary between two comuni: per-column statistics
  can only bound a (comune, street) pair loosely, so a client reads it to be
  safe. The streets file could carry the index of the access-point row groups
  each street occupies, as the gazetteer contract's `geometry_ref` does for
  boundaries, and a client would then fetch exactly those groups. That is a
  decision for the package (phase 2). Phase 4 did not need it: the page
  index narrows the read to the pages of the street.

## Today's search, for comparison

The viewer today downloads `comuni-h3.json` (591 KiB) and every H3 tile of
the chosen comune:

| Comune | Today | The index, first address |
|---|---|---|
| Vacone | 898 KiB (one tile, 307 KiB) | 2,316 KiB |
| Roma | 38,402 KiB (13 tiles, 37,811 KiB) | 4,699 KiB |

The index costs more for a small comune's first search and much less for a
large one, because it never downloads the addresses of streets the user is
not looking for. Later searches in the same comune cost something where today
they cost nothing once the tiles are loaded: in phase 1 one access-point group
at most, with the page layout of phase 4 one round of page reads for each
street not seen before (see below).

## Phase 4: page reads of the access points

Phase 1 left a street's house numbers as the slowest step: a whole row group
of `civici.parquet` is 725 KB to 730 KB, and on a link of 4 Mbit/s with 100
ms a round trip (the model the spike used: 100 ms from request to first byte,
then the transfers in flight share the 4 Mbit/s) VIA APPIA NUOVA in Rome took
6.1 s and VIA SAN GIOVANNI in Vacone 3.1 s. About 450 KB of each
group were the dictionary pages of `id`, `lon` and `lat`, and a page read
fetches the whole dictionary page of a column chunk.

### The layout

`civici.parquet` is rewritten with these settings, and nothing else about it
changes (columns, sort, statistics, declared sort and row groups of 32,768
rows stay):

- no dictionary on `id`, `lon` and `lat`; the dictionary stays on
  `codice_istat`, `street_id`, `number`, `suffix`, `specificita` and `metrico`
  (`out_of_bounds` is a boolean and never has one);
- data pages of about 16 KB and at most 2,048 rows, so a full column chunk has
  16 data pages. Without the row cap, the dictionary-encoded `codice_istat`
  and `street_id` pages, which are runs of small indices, would stay under
  the byte limit and reach pyarrow's default of 20,000 rows, and the column
  index could not narrow a street below half a row group;
- the page index (column index and offset index) on every column chunk.

| | Before | Now |
|---|---|---|
| Size | 425,296,173 bytes (406 MiB) | 332,682,279 bytes (317 MiB) |
| Footer | 775,655 bytes | 761,563 bytes |
| Row groups | 633 of 32,768 rows | 633 of 32,768 rows |
| Data pages per full column chunk | 2 | 16 |

The file is 22% smaller, almost all of it from dropping the three
dictionaries. `vie.parquet` and the gazetteer are unchanged.

### What a street waits for

The package reads a street with `parquetReadObjects` and a filter on
`codice_istat` and `street_id`, with `usePageIndex: true`. Once a comune's
streets are in memory it fetches in the background the footer of
`civici.parquet` and the page index of that comune's row groups, so choosing a
street costs only its data pages and their dictionary pages. The script
`packages/geocoder/scripts/measure-street-reads.ts` reproduces the table on
the same link model; each street is read by the package itself, and its rows
equal those of a read of the whole row groups.

A street takes 16 to 52 requests, and a browser does not always send them all
at once. The script runs every street under two models of the connection. "Multiplexed"
is HTTP/2 or HTTP/3, where all requests go out together. "6 connections" is
HTTP/1.1, where a browser keeps at most six requests in flight per origin and
the rest queue; the model takes the six connections as already open and adds no
TLS setup, so it is a lower bound. The default data host, the r2.dev URL in
`src/config.ts`, negotiates HTTP/1.1 (checked with curl: no HTTP/2, no
`Alt-Svc`), so the 6-connection waits are the ones to expect from it. A custom
domain in front of the bucket would give HTTP/2 and HTTP/3.

Waits are given as multiplexed / over 6 connections.

| Street | Prefetch (footer and page index) | Street after the prefetch | Street with no prefetch |
|---|---|---|---|
| Roma, VIA APPIA NUOVA (1,214 points) | 843 KB, 3 requests, 1.89 s / 1.89 s | 150 KB, 48 requests, 1 round, 0.40 s / 0.95 s | 993 KB, 51 requests, 3 rounds, 2.29 s / 2.79 s |
| Roma, VIA CASILINA (1,938) | 843 KB, 3 requests, 1.89 s / 1.89 s | 152 KB, 48 requests, 1 round, 0.40 s / 0.93 s | 995 KB, 51 requests, 3 rounds, 2.29 s / 2.85 s |
| Roma, VIA DEL CORSO (414) | 843 KB, 3 requests, 1.89 s / 1.89 s | 114 KB, 48 requests, 1 round, 0.33 s / 0.93 s | 957 KB, 51 requests, 3 rounds, 2.21 s / 2.81 s |
| Roma, VIA ANTONIO BERTOLONI (86; straddles a row-group boundary) | 843 KB, 3 requests, 1.89 s / 1.89 s | 152 KB, 52 requests, 1 round, 0.40 s / 1.00 s | 995 KB, 55 requests, 3 rounds, 2.29 s / 2.91 s |
| Vacone, VIA SAN GIOVANNI (53) | 767 KB, 3 requests, 1.73 s / 1.73 s | 66 KB, 16 requests, 1 round, 0.23 s / 0.41 s | 833 KB, 19 requests, 3 rounds, 1.97 s / 2.14 s |
| Retorbido, VIA FONTI (305; median comune, longest street) | 767 KB, 3 requests, 1.73 s / 1.73 s | 69 KB, 16 requests, 1 round, 0.24 s / 0.41 s | 836 KB, 19 requests, 3 rounds, 1.97 s / 2.15 s |

Before the change the same two streets waited 6.1 s (Rome) and 3.1 s (Vacone).
The prefetch runs while the user is still typing, so it is on the user's path
only for a number typed within about two seconds of the streets arriving, and
that search joins the prefetch under way instead of repeating it. Most Roma
streets cost 48 requests in one round, because the two groups that straddle a
boundary between comuni still cost one page per column each. VIA ANTONIO
BERTOLONI, which straddles one of Rome's internal row-group boundaries, costs
52 requests, still one round: 152 KB, 0.40 s multiplexed and 1.00 s over 6
connections. Over 6 connections a Roma street waits 0.93 s to 1.00 s, against
0.33 s to 0.40 s multiplexed; Vacone and Retorbido wait 0.41 s against 0.23 s
and 0.24 s. The waits come from the model; they have not been measured in a
browser against R2.

### What it costs

- Each street not seen before costs one round of page reads, 0.2 s to 0.4 s
  multiplexed and 0.4 s to 1.0 s over 6 connections on the model. A row
  group read once used to serve every later street in the same groups. A
  second number on the same street, or the street list, costs nothing.
- A street takes 16 to 52 requests: 16 for a street of a small comune such as
  Vacone, 48 to 52 for one in Roma. They go out together only over HTTP/2 or
  HTTP/3; over HTTP/1.1, which the r2.dev URL negotiates, they go six at a time.
  Each counts as a read operation on R2.
- The 762 KB footer of `civici.parquet` is fetched when a comune's streets
  load, even if the user never types a number. In national mode, typing only
  the name of a comune does not load streets, so it does not trigger it.
- An index file written without small pages and a page index (any release
  before this one) still reads correctly, but loses the cache of whole row
  groups: each new street rereads its groups' column chunks, at least 1.8 MB
  for a Rome street.

## Interoperability with @cngeo/geocoder-core

`@cngeo/geocoder-core` 0.3.1, from `cholmes/cng-map-widgets` at commit
`56dac2e82839e491ac70f5a744221256ea76cd27` (2026-11-25), loaded our gazetteer
from its STAC Collection, `gazetteer/collection.json`, served over HTTP with
range requests, with hyparquet 1.33.0 injected through `setHyparquetModules`.

| Query | First result |
|---|---|
| `vacone` | `057072` Vacone, Rieti, bbox 12.6375, 42.3718, 12.6597, 42.3931 |
| `aldein` | `021001` Aldein, Bolzano/Bozen (the German alternate of Aldino) |
| `sant ambrogio` | `001255` Sant'Ambrogio di Torino, found through the spelling with a space |
| `castro` | `016065` Castro, Bergamo, with `moreCount: 1` |

geocoder-core collapses places with the same name, country and level into one
result (`dedupeByNameCountryLevel`): Castro in the province of Lecce
(`075096`) is in that result's `collapsed` list, without its province. Our
package keeps the two apart, with their provinces, as the design asks.
