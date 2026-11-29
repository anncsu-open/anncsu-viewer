# Geocoder test fixtures

`data/` holds a small geocoding index cut from the national ANNCSU file of the 2026-11-02 release. `vacone/` holds the address index of Vacone alone, as a comune that publishes only its own addresses would. `edge-cases/` holds an address index of five streets from other comuni, for cases `data/` lacks. `make_fixtures.py` builds all three with the functions of `scripts/build_geocoding_index.py`, so the files have the format of the published index. They are committed, so the tests run without the national file.

To rebuild them you need `data/anncsu-indirizzi.parquet` and `data/comuni.json` at the repository root:

```sh
uv run packages/geocoder/test/fixtures/make_fixtures.py
uv run scripts/check_geocoding_index.py packages/geocoder/test/fixtures/data
uv run scripts/check_geocoding_index.py packages/geocoder/test/fixtures/vacone
uv run scripts/check_geocoding_index.py packages/geocoder/test/fixtures/edge-cases
```

The script reads only those two files, not the H3 tiles. The build is deterministic: the same inputs give the same bytes and checksums. The script deletes only the collection folders it writes (`data/gazetteer`, `data/indirizzi-index`, `vacone/indirizzi-index` and `edge-cases/indirizzi-index`) before building them again.

## Layout

The same as `data/` in the repository:

| Path | Content |
|---|---|
| `gazetteer/collection.json`, `gazetteer/index.json` | the comuni collection and its file facts |
| `gazetteer/2026-11-02/comuni.parquet` | 11 rows, 3 row groups of 4 rows |
| `indirizzi-index/collection.json`, `indirizzi-index/index.json` | the address collection and its file facts |
| `indirizzi-index/2026-11-02/vie.parquet` | 430 streets, 7 row groups of 64 rows |
| `indirizzi-index/2026-11-02/civici.parquet` | 10,848 access points, 43 row groups of 256 rows, pages of at most 32 rows, with the page index |

The row groups are much smaller than in the published index (4096 and 32768 rows), so that a comune or a long street spans several of them, as at national scale. The pages of `civici.parquet` hold at most 32 rows (2048 in the published index), so that a street of a few dozen access points spans several pages of a row group. The gazetteer's groups have 4 rows, so that its 11 rows make 3 groups and the prefix "sant" spans two of them ("sant ambrogio di torino" ends group 1, "sant'ambrogio di torino" starts group 2). The collections are minimal: the roles, hrefs, `file:*`, `table:row_count` and the `gazetteer:*` or `address_index:*` fields the reader uses, and in `data/` a `related` link from each collection to the other. `vacone/` and `edge-cases/` have no gazetteer, so their collection has no `related` link.

`vacone/` has the same address layout, with no gazetteer:

| Path | Content |
|---|---|
| `indirizzi-index/collection.json`, `indirizzi-index/index.json` | the address collection and its file facts |
| `indirizzi-index/2026-11-02/vie.parquet` | Vacone's 30 streets, 1 row group of 64 rows |
| `indirizzi-index/2026-11-02/civici.parquet` | Vacone's 382 access points, 2 row groups of 256 rows |

Every row group of it holds Vacone alone, so a client lists the comuni of this index from the statistics of `codice_istat`, without reading a row group.

`edge-cases/` has the same address layout, with no gazetteer: 5 streets (1 row group) and 14 access points (1 row group).

| Code | Comune | Street id | Street | Why |
|---|---|---|---|---|
| 066056 | Montereale | 1255877, 1255989 | VIA PERNICE | two streets of one name, both with range 2 to 2 and a number 2 |
| 047024 | San Marcello Piteglio | 625212, 1016873 | LOCALITA' POGGIO AL VENTO | two streets of one name, the second with no range (only a `metrico` 14) |
| 009029 | Finale Ligure | 677187 | VIA DEL PORA | 14 plain and with suffixes 2, 3, 5, 6, 7, 8, 11, 12 |

In `data/` no two streets of one name have the same range or no range, and no number has suffixes of digits whose text order differs from their order by value.

## What is in them

Every access point of these comuni:

| Code | Comune | Why |
|---|---|---|
| 057072 | Vacone | the main test comune |
| 016065 | Castro (Bergamo) | two comuni with the same name |
| 075096 | Castro (Lecce) | |
| 021001 | Aldino | German name Aldein, and German street names |
| 001255 | Sant'Ambrogio di Torino | apostrophe in the comune name |
| 034030 | Roccabianca | two streets named STRADA SAN ROCCO |

Only some streets of these comuni, which are too large to take whole:

| Code | Street id | Street | Why |
|---|---|---|---|
| 058091 | 909003 | Roma, VIA CASILINA | the street with most access points (1,938), across 9 row groups |
| 058091 | 907385 | Roma, VIA APPIA ANTICA | sorts before VIA CASILINA, so that one starts mid-group |
| 058091 | 910313 | Roma, VIA DEI FORI IMPERIALI | one access point |
| 058091 | 911145 | Roma, PIAZZA DEL POPOLO | a name Savona has too |
| 058091 | 917833 | Roma, PIAZZA NAVONA | |
| 009056 | 720648 | Savona, VIA NIZZA | 204 red numbers, `specificita` ROSSO |
| 009056 | 720333 | Savona, VIA ALBA | |
| 009056 | 720476 | Savona, PIAZZA DEL POPOLO | |
| 009056 | 720663 | Savona, VIA PIA | |
| 009056 | 720733 | Savona, PIAZZA SISTO IV | |
| 086009 | 115702 | Enna, VIA VALGUARNERA | number 2 is `out_of_bounds` |
| 086009 | 115818 | Enna, TRAZZERA REGIA ENNA PIAZZA ARMERINA MIRABELLA | one access point with `metrico` 8346 and no number |
| 086009 | 115418 | Enna, VIA CERAMI | number 1 twice (ids 2075673 and 2075674) |

The comuni of the first table have no out-of-bounds access point, no `metrico` and no number given twice on a street, so the three Enna streets bring those cases.

## Facts the tests rely on

- Vacone: VIA SAN GIOVANNI (468312, numbers 1 to 54), PIAZZA SAN GIOVANNI (468313, 1 to 6), VICOLO SAN GIOVANNI (468311, only 2, 4, 6, 8), VIA DELLA LIBERTA' (468301) with 12 and 12 A. Its streets span two row groups of `vie.parquet` and its access points three of `civici.parquet`. VIA VILLA DI ORAZIO and STRADA VILLIANO make a pair where "villa" finds one by a word and the other by a typo; VIA DEL COLLE has a word one letter from the street type CALLE.
- Roccabianca: STRADA SAN ROCCO 807351 (numbers 1 to 22) and 807372 (numbers 1 to 30, with 2 A, 2 B, 2 C), STRADELLO SAN ROCCO (807350) and VIALE ROCCA.
- Savona: VIA NIZZA has 9 in four forms (9, 9 rosso, 9 A, 9 A rosso), and 10 only as 10 rosso and 10 A.
- Roma: VIA DEI FORI IMPERIALI has a single number, 25.
- Both Castro have VIA GIUSEPPE GARIBALDI (124845 in 016065, 1025734 in 075096).
- Aldino has the alternate name Aldein (`name_lang` deu) and 35 German street names, such as BADERWEG for VIA BADER (1210567).
- Sant'Ambrogio di Torino has a second gazetteer row spelled with a space. Its VIA FRATELLI CERVI has 10 and 10/1 to 10/9, suffixes of digits.
