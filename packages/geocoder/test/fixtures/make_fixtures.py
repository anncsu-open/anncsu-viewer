# /// script
# requires-python = ">=3.11"
# dependencies = [
#     "duckdb==2.0.0",
#     "pyarrow",
# ]
# ///
"""Build the small geocoding index the package tests read.

Usage:
    uv run packages/geocoder/test/fixtures/make_fixtures.py

Cuts a few comuni and streets out of the national ANNCSU file and builds the
three index files from them with scripts/build_geocoding_index.py, so the
fixtures have the same format as the published index. The row groups are
small (4, 64 and 256 rows) so that a name prefix, a comune or a street spans
more than one of them, as it does at national scale. The script then writes
the index.json files and two minimal STAC collections with the fields the
reader needs.

It also builds two address indexes on their own, each in its own folder: the
one of Vacone alone, as a comune that publishes only its own addresses would,
and one of a few streets from other comuni for cases the first tree lacks.

README.md, next to this script, lists what the fixtures contain and why.
"""

import argparse
import json
import shutil
import sys
import tempfile
from pathlib import Path

import duckdb

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[3]
# The builder and its normalization module live in scripts/, which is no package.
sys.path.insert(0, str(REPO / "scripts"))

from build_geocoding_index import (
    ACCESS_POINTS_SORT,
    STREETS_SORT,
    build_access_points,
    build_gazetteer,
    build_streets,
    write_index,
)
from geocoding_normalize import NAME_NORMALIZATION, STREET_NORMALIZATION

RELEASE = "2026-11-02"
# The fixture gazetteer has 11 rows: groups of 4 make three, and put the two
# spellings of Sant'Ambrogio di Torino in different groups.
GAZETTEER_ROWS = 4
STREETS_ROWS = 64
ACCESS_POINTS_ROWS = 256

# Every access point of these comuni.
WHOLE_COMUNI = {
    "057072": "Vacone",
    "016065": "Castro (Bergamo)",
    "075096": "Castro (Lecce)",
    "021001": "Aldino, German name Aldein",
    "001255": "Sant'Ambrogio di Torino",
    "034030": "Roccabianca, two streets named STRADA SAN ROCCO",
}

# The comune of the one-comune address index.
ONE_COMUNE = "057072"

# Only these streets, as (codice_istat, street_id). Roma and Savona are too
# large to take whole. The comuni above have no out-of-bounds access point,
# no METRICO and no number given twice on a street, so three small streets of
# Enna bring those cases.
STREETS = {
    ("058091", 909003): "Roma, VIA CASILINA, the street with most access points",
    ("058091", 907385): "Roma, VIA APPIA ANTICA, sorts before VIA CASILINA",
    ("058091", 910313): "Roma, VIA DEI FORI IMPERIALI, one access point",
    ("058091", 911145): "Roma, PIAZZA DEL POPOLO, a name Savona has too",
    ("058091", 917833): "Roma, PIAZZA NAVONA",
    ("009056", 720648): "Savona, VIA NIZZA, 204 red (ROSSO) numbers",
    ("009056", 720333): "Savona, VIA ALBA",
    ("009056", 720476): "Savona, PIAZZA DEL POPOLO",
    ("009056", 720663): "Savona, VIA PIA",
    ("009056", 720733): "Savona, PIAZZA SISTO IV",
    ("086009", 115702): "Enna, VIA VALGUARNERA, one access point out of bounds",
    ("086009", 115818): "Enna, TRAZZERA REGIA ..., METRICO without a number",
    ("086009", 115418): "Enna, VIA CERAMI, number 1 given twice",
}

# The streets of the edge-case address index. The comuni above have no two
# streets of one name whose ranges are equal or missing, and no number whose
# suffixes of digits sort differently as text and as numbers.
EDGE_CASE_STREETS = {
    ("066056", 1255877): "VIA PERNICE, range 2-2, as the next one",
    ("066056", 1255989): "VIA PERNICE, range 2-2, as the previous one",
    ("047024", 625212): "LOCALITA' POGGIO AL VENTO, range 1-1",
    ("047024", 1016873): "LOCALITA' POGGIO AL VENTO, no range",
    ("009029", 677187): "VIA DEL PORA, 14 with suffixes 2 to 12",
}

# As scripts/build_catalog.py declares them.
GAZETTEER_EXTENSION = (
    "https://cholmes.github.io/stac-gazetteer/gazetteer/v1.0.0/schema.json"
)
ADDRESS_INDEX_EXTENSION = (
    "https://raw.githubusercontent.com/anncsu-open/anncsu-viewer/main/"
    "geocoding/address-index/v0.1.0/schema.json"
)
FILE_SCHEMA = "https://stac-extensions.github.io/file/v2.1.0/schema.json"
TABLE_SCHEMA = "https://stac-extensions.github.io/table/v1.2.0/schema.json"
PARQUET = "application/vnd.apache.parquet"


def extract(
    source: Path, out: Path, comuni: list[str], streets: list[tuple[str, int]]
) -> None:
    """Write the selected rows of the national file, in its own columns."""
    duckdb.sql(
        """
        COPY (
            SELECT * EXCLUDE (geometry)
            FROM read_parquet($source)
            WHERE list_contains($comuni, CODICE_ISTAT)
               OR list_contains($streets, CODICE_ISTAT || ':' || PROGRESSIVO_NAZIONALE)
        ) TO $out (FORMAT parquet)
        """,
        params={
            "source": str(source),
            "out": str(out),
            "comuni": comuni,
            "streets": [f"{code}:{street}" for code, street in streets],
        },
    )


def bbox_of(path: Path) -> list[float]:
    """The extent of a gazetteer or streets file, from its bbox column."""
    [row] = duckdb.sql(
        """
        SELECT min(bbox.xmin), min(bbox.ymin), max(bbox.xmax), max(bbox.ymax)
        FROM read_parquet($path)
        """,
        params={"path": str(path)},
    ).fetchall()
    return list(row)


def collection(
    collection_id: str,
    description: str,
    extension: str,
    bbox: list[float],
    fields: dict,
    assets: dict,
) -> dict:
    """A STAC Collection with only what the reader and the validator need."""
    return {
        "type": "Collection",
        "stac_version": "1.1.0",
        "stac_extensions": [extension, FILE_SCHEMA, TABLE_SCHEMA],
        "id": collection_id,
        "description": description,
        "license": "CC-BY-4.0",
        "extent": {
            "spatial": {"bbox": [bbox]},
            "temporal": {"interval": [[f"{RELEASE}T00:00:00Z", None]]},
        },
        "version": RELEASE,
        **fields,
        "assets": assets,
        "links": [],
    }


def asset(entry: dict, role: str, prefix: str, extra: dict | None = None) -> dict:
    """One Parquet asset from its index.json entry, as build_catalog.py writes it."""
    return {
        "href": entry["href"],
        "type": PARQUET,
        "roles": ["data", role],
        "file:size": entry["size"],
        "file:checksum": entry["checksum"],
        "table:row_count": entry["rows"],
        **(extra or {}),
        f"{prefix}:row_groups": entry["row_groups"],
        f"{prefix}:row_group_rows": entry["row_group_rows"],
        f"{prefix}:footer_metadata_bytes": entry["footer_metadata_bytes"],
    }


def write_json(path: Path, document: dict) -> None:
    path.write_text(json.dumps(document, indent=2, ensure_ascii=False) + "\n")


def write_address_collection(
    index_dir: Path, bbox: list[float], description: str
) -> None:
    """The address collection of a built index, from its index.json."""
    files = json.loads((index_dir / "index.json").read_text())["files"]
    write_json(
        index_dir / "collection.json",
        collection(
            "indirizzi-index",
            description,
            ADDRESS_INDEX_EXTENSION,
            bbox,
            {
                "address_index:normalization": STREET_NORMALIZATION,
                "address_index:place_column": "codice_istat",
            },
            {
                "streets": asset(
                    files["vie"],
                    "address-streets",
                    "address_index",
                    {"address_index:sort": STREETS_SORT},
                ),
                "access-points": asset(
                    files["civici"],
                    "address-points",
                    "address_index",
                    {"address_index:sort": ACCESS_POINTS_SORT},
                ),
            },
        ),
    )


def report(built: dict[str, dict]) -> None:
    for name, facts in built.items():
        print(
            f"{name}: {facts['rows']} rows, {facts['row_groups']} row groups, "
            f"{facts['size']} bytes"
        )


def build_all(source: Path, comuni: Path, out: Path) -> None:
    """The gazetteer and the address index of every selected comune and street."""
    gazetteer_dir = out / "gazetteer"
    index_dir = out / "indirizzi-index"
    # A previous release folder would linger next to the new one. Only the two
    # collection folders go, so a mistaken --out such as data/ keeps the rest.
    for collection_dir in (gazetteer_dir, index_dir):
        shutil.rmtree(collection_dir, ignore_errors=True)
    with tempfile.TemporaryDirectory() as tmp:
        addresses = Path(tmp) / "addresses.parquet"
        extract(source, addresses, sorted(WHOLE_COMUNI), sorted(STREETS))
        gazetteer = build_gazetteer(
            addresses,
            comuni,
            gazetteer_dir / RELEASE / "comuni.parquet",
            GAZETTEER_ROWS,
        )
        streets = build_streets(
            addresses, comuni, index_dir / RELEASE / "vie.parquet", STREETS_ROWS
        )
        access_points = build_access_points(
            addresses, index_dir / RELEASE / "civici.parquet", ACCESS_POINTS_ROWS
        )
    write_index(gazetteer_dir, RELEASE, {"comuni": gazetteer})
    write_index(index_dir, RELEASE, {"vie": streets, "civici": access_points})

    bbox = bbox_of(Path(gazetteer["path"]))
    files = json.loads((gazetteer_dir / "index.json").read_text())["files"]
    write_json(
        gazetteer_dir / "collection.json",
        collection(
            "gazetteer",
            "Test fixture: the comuni of the geocoder package tests.",
            GAZETTEER_EXTENSION,
            bbox,
            {
                "gazetteer:levels": [3],
                "gazetteer:normalization": NAME_NORMALIZATION,
                "gazetteer:sort": "name_norm",
            },
            {"index": asset(files["comuni"], "gazetteer-index", "gazetteer")},
        ),
    )
    write_address_collection(
        index_dir,
        bbox,
        "Test fixture: the streets and access points of the geocoder package tests.",
    )
    report({"comuni": gazetteer, "vie": streets, "civici": access_points})


def build_address_index(
    source: Path,
    comuni: Path,
    out: Path,
    keep: tuple[list[str], list[tuple[str, int]]],
    description: str,
) -> None:
    """An address index alone, with no gazetteer, of the comuni and streets kept."""
    index_dir = out / "indirizzi-index"
    shutil.rmtree(index_dir, ignore_errors=True)
    with tempfile.TemporaryDirectory() as tmp:
        addresses = Path(tmp) / "addresses.parquet"
        extract(source, addresses, *keep)
        streets = build_streets(
            addresses, comuni, index_dir / RELEASE / "vie.parquet", STREETS_ROWS
        )
        access_points = build_access_points(
            addresses, index_dir / RELEASE / "civici.parquet", ACCESS_POINTS_ROWS
        )
    write_index(index_dir, RELEASE, {"vie": streets, "civici": access_points})
    write_address_collection(index_dir, bbox_of(Path(streets["path"])), description)
    report({f"vie in {out.name}": streets, f"civici in {out.name}": access_points})


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--input", type=Path, default=REPO / "data" / "anncsu-indirizzi.parquet"
    )
    parser.add_argument("--comuni", type=Path, default=REPO / "data" / "comuni.json")
    parser.add_argument("--out", type=Path, default=HERE / "data")
    parser.add_argument("--out-one-comune", type=Path, default=HERE / "vacone")
    parser.add_argument("--out-edge-cases", type=Path, default=HERE / "edge-cases")
    args = parser.parse_args(argv)

    build_all(args.input, args.comuni, args.out)
    build_address_index(
        args.input,
        args.comuni,
        args.out_one_comune,
        ([ONE_COMUNE], []),
        "Test fixture: the streets and access points of Vacone alone.",
    )
    build_address_index(
        args.input,
        args.comuni,
        args.out_edge_cases,
        ([], sorted(EDGE_CASE_STREETS)),
        "Test fixture: same-name streets that their ranges cannot tell apart, "
        "and suffixes of digits.",
    )


if __name__ == "__main__":
    main()
