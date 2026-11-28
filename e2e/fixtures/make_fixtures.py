# /// script
# requires-python = ">=3.11"
# dependencies = [
#     "duckdb==2.0.1",
# ]
# ///
"""Write the file the municipal map layer reads in the end-to-end tests.

Usage:
    uv run e2e/fixtures/make_fixtures.py

It writes Vacone's addresses to data/anncsu-indirizzi.parquet. The rows come
from the published catalog and keep its schema, including the
GEOMETRY('OGC:CRS84') column that DuckDB-Wasm needs a workaround to read.

The searches read the geocoder package's test fixtures, which the e2e server
copies next to this file (see playwright.config.ts).
"""

from pathlib import Path

import duckdb

PUBLIC_BASE = "https://pub-1e760dc850cb4a5aa5f8afb77713f8cd.r2.dev"
CODICE_ISTAT = "057072"  # Vacone
OUT = Path(__file__).resolve().parent / "data"


def main() -> None:
    con = duckdb.connect()
    con.sql("INSTALL spatial; LOAD spatial;")
    # The bucket's comuni index names the one H3 tile that holds Vacone.
    # DuckDB rather than urllib: the bucket refuses Python's default client.
    (h3_cells,) = con.sql(
        f"SELECT h3_cells FROM read_json('{PUBLIC_BASE}/comuni-h3.json') "
        f"WHERE codice_istat = '{CODICE_ISTAT}'"
    ).fetchall()[0]
    (cell,) = h3_cells

    OUT.mkdir(parents=True, exist_ok=True)
    target = OUT / "anncsu-indirizzi.parquet"
    rows = (
        f"SELECT * FROM read_parquet('{PUBLIC_BASE}/tiles/h3_cell={cell}/{cell}.parquet') "
        f"WHERE CODICE_ISTAT = '{CODICE_ISTAT}' ORDER BY PROGRESSIVO_ACCESSO"
    )
    con.sql(f"COPY ({rows}) TO '{target}' (FORMAT PARQUET, COMPRESSION ZSTD)")
    count, geometry = con.sql(
        f"SELECT count(*), any_value(typeof(geometry)) FROM read_parquet('{target}')"
    ).fetchall()[0]
    print(f"{target.relative_to(OUT)}: {count} rows, {geometry}")


if __name__ == "__main__":
    main()
