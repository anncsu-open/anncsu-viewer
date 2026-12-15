# /// script
# requires-python = ">=3.11"
# dependencies = [
#     "geoparquet-io>=1.8.0",
#     "duckdb==2.0.0",
#     "httpx",
#     "typer",
# ]
# [tool.uv]
# # geoparquet-io caps DuckDB below 1.6 for the S2 extension, which this
# # project does not use. See scripts/test_dependencies.py.
# override-dependencies = ["duckdb==2.0.0"]
# ///
"""Download ANNCSU Italian address dataset and convert to GeoParquet.

Usage:
    uv run scripts/update_data.py
    uv run scripts/update_data.py --force   # skip freshness check

The script downloads the full Italian address CSV from the ANNCSU open data
portal, loads it into DuckDB, creates point geometries from coordinates,
and exports the result as a spatially-sorted GeoParquet file. It also keeps
the release as received: the ZIP and a lossless raw Parquet of the CSV go to
data/rilasci/<date>/ and an entry is appended to data/rilasci/releases.json.

It checks whether the remote dataset is newer than the last update by
comparing the date embedded in the CSV filename inside the zip archive
with the last commit date of the existing GeoParquet file.
"""

import io
import json
import multiprocessing
import os
import re
import shutil
import time
import zipfile
from datetime import datetime, timezone
from pathlib import Path

import duckdb
import httpx
import typer
from anncsu_archive import (
    INDIRIZZARIO,
    QUOTE,
    STRADARIO,
    archive_latest,
    normalize_csv,
)
from anncsu_archive import append_release as archive_append_release
from anncsu_archive import csv_to_raw_parquet as archive_csv_to_raw_parquet
from anncsu_archive import release_entry as archive_release_entry
from anncsu_archive import sha256_of as archive_sha256_of

ANNCSU_URL = (
    "https://anncsu.open.agenziaentrate.gov.it"
    "/age-inspire/opendata/anncsu/getds.php?INDIR_ITA"
)
OUTPUT_DIR = Path(__file__).resolve().parent.parent / "data"
OUTPUT_FILE = OUTPUT_DIR / "anncsu-indirizzi.parquet"
PMTILES_FILE = OUTPUT_DIR / "anncsu-indirizzi.pmtiles"
TILES_DIR = OUTPUT_DIR / "tiles"
COMUNI_FILE = OUTPUT_DIR / "comuni.json"
COMUNI_H3_FILE = OUTPUT_DIR / "comuni-h3.json"
BOUNDARIES_FILE = OUTPUT_DIR / "istat-boundaries.parquet"
MARKER_FILE = OUTPUT_DIR / ".last_remote_date"
RELEASES_DIR = OUTPUT_DIR / "rilasci"
RELEASES_FILE = RELEASES_DIR / "releases.json"
H3_RESOLUTION = 5
# DuckDB's memory limit for the H3 partition. The sort by cell spills to
# disk beyond it.
H3_MEMORY_LIMIT = "4GB"
TAIL_SIZE = 65536
DOWNLOAD_TIMEOUT = 600
MAX_RETRIES = 3
RETRY_WAIT = 30

# Columns the CSV sampler infers as BIGINT but that contain non-integer values
# downstream (decimal quotes for QUOTA, alphanumeric Belfiore codes for
# CODICE_COMUNALE_ACCESSO). Forcing them to VARCHAR avoids ~2.4% of rows being
# silently dropped via ignore_errors=true at materialization.
CSV_FORCED_VARCHAR = {"QUOTA": "VARCHAR", "CODICE_COMUNALE_ACCESSO": "VARCHAR"}


def _check_tippecanoe() -> None:
    """Raise early if tippecanoe is not installed."""
    if shutil.which("tippecanoe") is None:
        raise SystemExit(
            "tippecanoe not found in PATH. Install it before running:\n"
            "  macOS:  brew install tippecanoe\n"
            "  Ubuntu: sudo apt-get install tippecanoe"
        )
    print("tippecanoe is available")


def _check_server_available() -> None:
    """Raise early if the ANNCSU server is not reachable or returns an error.

    Uses a single-byte GET range request instead of HEAD because the
    Akamai CDN in front of the ANNCSU portal blocks HEAD requests with 403.
    """
    print("Checking ANNCSU server availability ...")
    try:
        response = httpx.get(
            ANNCSU_URL,
            headers={"Range": "bytes=0-0"},
            follow_redirects=True,
            timeout=30,
        )
    except httpx.TransportError as exc:
        raise SystemExit(f"ANNCSU server unreachable: {exc}") from exc
    if response.status_code == 403:
        raise SystemExit(
            f"ANNCSU server returned 403 Forbidden — the service may be "
            f"temporarily unavailable. Retry later."
        )
    if response.status_code >= 400:
        raise SystemExit(
            f"ANNCSU server returned HTTP {response.status_code}. Retry later."
        )
    print("Server is available")


def get_remote_date() -> datetime | None:
    """Fetch the zip tail to extract the CSV date from its filename."""
    print("Checking remote dataset date ...")
    try:
        response = httpx.get(
            ANNCSU_URL,
            headers={"Range": f"bytes=-{TAIL_SIZE}"},
            follow_redirects=True,
            timeout=60,
        )
        response.raise_for_status()
    except httpx.HTTPStatusError as exc:
        print(f"Warning: could not fetch remote date (HTTP {exc.response.status_code})")
        return None
    except httpx.TransportError as exc:
        print(f"Warning: could not fetch remote date ({exc})")
        return None

    matches = re.findall(rb"INDIR_ITA_(\d{8})\.csv", response.content)
    if not matches:
        print("Could not determine remote date, will proceed with download")
        return None

    date_str = matches[-1].decode()
    remote_date = datetime.strptime(date_str, "%Y%m%d").replace(tzinfo=timezone.utc)
    print(f"Remote dataset date: {remote_date.date()}")
    return remote_date


def get_local_date() -> datetime | None:
    """Read the last downloaded dataset date from the marker file."""
    if not MARKER_FILE.exists():
        return None

    try:
        date_str = MARKER_FILE.read_text().strip()
        local_date = datetime.strptime(date_str, "%Y%m%d").replace(tzinfo=timezone.utc)
        print(f"Last downloaded dataset date: {local_date.date()}")
        return local_date
    except (ValueError, OSError):
        return None


def save_remote_date(remote_date: datetime) -> None:
    """Persist the remote dataset date to the marker file after a successful download."""
    MARKER_FILE.write_text(remote_date.strftime("%Y%m%d"))


def is_update_needed(remote_date: datetime | None = None) -> bool:
    """Check if the remote dataset is newer than the local one."""
    if remote_date is None:
        remote_date = get_remote_date()
    if remote_date is None:
        return True

    local_date = get_local_date()
    if local_date is None:
        print("No marker file found, will download")
        return True

    if remote_date > local_date:
        print("Remote dataset is newer, will download")
        return True

    print("Local data is up to date, skipping download")
    return False


def download_and_extract() -> tuple[Path, bytes]:
    """Download the ANNCSU zip and extract the CSV.

    Returns the CSV path and the ZIP bytes: the archive step keeps the ZIP
    as received, and the portal serves only the latest release, so this is
    the one chance to save it.
    """
    print(f"Downloading from {ANNCSU_URL} ...")
    for attempt in range(1, MAX_RETRIES + 1):
        try:
            data = io.BytesIO()
            with httpx.stream(
                "GET", ANNCSU_URL, follow_redirects=True, timeout=DOWNLOAD_TIMEOUT
            ) as resp:
                resp.raise_for_status()
                total = int(resp.headers.get("content-length", 0))
                downloaded = 0
                for chunk in resp.iter_bytes(chunk_size=1024 * 1024):
                    data.write(chunk)
                    downloaded += len(chunk)
                    mb = downloaded / (1024 * 1024)
                    if total:
                        pct = downloaded * 100 / total
                        print(
                            f"  {mb:.0f} MB / {total / (1024 * 1024):.0f} MB ({pct:.0f}%)"
                        )
                    else:
                        print(f"  {mb:.0f} MB downloaded ...")
            break
        except (httpx.HTTPStatusError, httpx.TransportError) as exc:
            if attempt == MAX_RETRIES:
                raise SystemExit(
                    f"Download failed after {MAX_RETRIES} attempts: {exc}"
                ) from exc
            print(
                f"Attempt {attempt}/{MAX_RETRIES} failed ({exc}), retrying in {RETRY_WAIT}s ..."
            )
            time.sleep(RETRY_WAIT)
    print(f"Downloaded {downloaded / (1024 * 1024):.1f} MB")

    data.seek(0)
    zip_bytes = data.getvalue()
    with zipfile.ZipFile(data) as zf:
        csv_names = [n for n in zf.namelist() if n.lower().endswith(".csv")]
        if not csv_names:
            raise RuntimeError(f"No CSV found in zip. Contents: {zf.namelist()}")
        csv_name = csv_names[0]
        print(f"Extracting {csv_name} ...")
        zf.extract(csv_name, OUTPUT_DIR)
        return OUTPUT_DIR / csv_name, zip_bytes


def csv_to_raw_parquet(csv_path: Path, parquet_path: Path) -> int:
    """Write the lossless raw Parquet of the civici CSV. Returns the row count."""
    return archive_csv_to_raw_parquet(csv_path, parquet_path, INDIRIZZARIO)


def sha256_of(path: Path) -> str:
    """Plain hex sha256 of a file. The catalog adds the multihash prefix."""
    return archive_sha256_of(path)


def release_entry(
    date: str,
    zip_path: Path,
    parquet_path: Path,
    rows: int,
    origin: str,
    note: str,
    archived: str,
) -> dict:
    """One entry of releases.json."""
    return archive_release_entry(
        date, zip_path, parquet_path, rows, origin, note, archived
    )


def append_release(index_path: Path, entry: dict) -> None:
    """Add or replace the entry for one date, keeping the index sorted."""
    archive_append_release(index_path, entry, INDIRIZZARIO)


def archive_release(zip_bytes: bytes, csv_path: Path, release_date: datetime) -> Path:
    """Keep the download: ZIP as received, raw Parquet, and an index entry.

    The portal serves only the latest release, so this is the only place the
    history accumulates. The files land in data/rilasci/<date>/, which git
    ignores; the workflow uploads them and commits the index.
    """
    date = release_date.strftime("%Y-%m-%d")
    ymd = release_date.strftime("%Y%m%d")
    release_dir = RELEASES_DIR / date
    release_dir.mkdir(parents=True, exist_ok=True)

    zip_path = release_dir / f"indirizzarioItalia_{ymd}.zip"
    zip_path.write_bytes(zip_bytes)
    print(f"Archived ZIP: {zip_path} ({len(zip_bytes) / (1024 * 1024):.1f} MB)")

    parquet_path = release_dir / f"INDIR_ITA_{ymd}.parquet"
    print("Converting the raw CSV to Parquet ...", flush=True)
    rows = csv_to_raw_parquet(csv_path, parquet_path)
    print(f"Raw Parquet: {parquet_path} ({rows:,} rows)")

    # The only wall-clock value in the pipeline. Written once into the index
    # and never recomputed, so the catalog generator stays deterministic.
    archived = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    append_release(
        RELEASES_FILE,
        release_entry(
            date,
            zip_path,
            parquet_path,
            rows,
            "original",
            "Scarico dal portale ANNCSU.",
            archived,
        ),
    )
    print(f"Release index updated: {RELEASES_FILE}")
    return release_dir


def _csv_types_clause() -> str:
    """Format CSV_FORCED_VARCHAR as a DuckDB ``types={...}`` clause."""
    entries = ", ".join(f"'{k}': '{v}'" for k, v in CSV_FORCED_VARCHAR.items())
    return f"types={{{entries}}}"


def _validate_row_count(csv_path: Path, parquet_path: Path) -> None:
    """Raise if the parquet has fewer rows than the CSV rows with coordinates.

    Sanity check that catches silent drops between input and output. The
    CSV count uses the same type overrides as ``csv_to_parquet`` so that
    the validator itself doesn't suffer from the bug it's meant to detect.
    """
    read_path, repaired = normalize_csv(csv_path)
    try:
        con = duckdb.connect()
        csv_count = con.execute(f"""
            SELECT COUNT(*)
            FROM read_csv(
                '{read_path}',
                header=true,
                auto_detect=true,
                ignore_errors=true,
                quote='{QUOTE}',
                escape='{QUOTE}',
                {_csv_types_clause()}
            )
            WHERE COORD_X_COMUNE IS NOT NULL
              AND COORD_Y_COMUNE IS NOT NULL
        """).fetchone()[0]
        parquet_count = con.execute(
            f"SELECT COUNT(*) FROM read_parquet('{parquet_path}')"
        ).fetchone()[0]
        con.close()
    finally:
        if repaired:
            read_path.unlink(missing_ok=True)

    if csv_count != parquet_count:
        delta = csv_count - parquet_count
        raise RuntimeError(
            f"Row count mismatch: CSV has {csv_count:,} rows with coordinates "
            f"but parquet has {parquet_count:,} ({delta:+,} delta). "
            f"This usually means a column type mismatch caused "
            f"ignore_errors=true to silently skip rows."
        )
    print(f"Row count check OK: {parquet_count:,} rows in CSV and parquet")


def csv_to_parquet(csv_path: Path) -> Path:
    """Load CSV into DuckDB, join with comuni, create geometries, and export as Parquet.

    Records split by a raw line feed are rejoined first. The repaired copy sits
    next to the CSV, inside data/ where git does not ignore it, so it is
    deleted before returning.
    """
    read_path, repaired = normalize_csv(csv_path)
    try:
        return _csv_to_parquet(read_path, csv_path)
    finally:
        if repaired:
            read_path.unlink(missing_ok=True)


def _csv_to_parquet(csv_path: Path, source_path: Path) -> Path:
    if not COMUNI_FILE.exists():
        raise RuntimeError(
            f"{COMUNI_FILE} not found. Run generate_comuni.py first: "
            "uv run scripts/generate_comuni.py"
        )

    print("Loading CSV into DuckDB ...")
    con = duckdb.connect()
    con.execute("INSTALL spatial; LOAD spatial;")
    con.execute("INSTALL h3 FROM community; LOAD h3;")

    # Load comuni lookup table from JSON array
    con.execute(f"""
        CREATE TABLE comuni AS
        SELECT codice_istat, nome_comune
        FROM read_json('{COMUNI_FILE}')
    """)

    comuni_count = con.execute("SELECT COUNT(*) FROM comuni").fetchone()[0]
    print(f"Loaded {comuni_count:,} comuni from lookup table")

    con.execute(f"""
        CREATE TABLE addresses AS
        SELECT
            a.CODICE_COMUNE,
            a.CODICE_ISTAT,
            c.nome_comune AS NOME_COMUNE,
            a.PROGRESSIVO_NAZIONALE,
            a.CODICE_COMUNALE,
            a.ODONIMO,
            a.DIZIONE_LINGUA1,
            a.DIZIONE_LINGUA2,
            a.PROGRESSIVO_ACCESSO,
            a.CODICE_COMUNALE_ACCESSO,
            a.CIVICO,
            a.ESPONENTE,
            a.SPECIFICITA,
            a.METRICO,
            a.PROGRESSIVO_SNC,
            CAST(REPLACE(a.COORD_X_COMUNE, ',', '.') AS DOUBLE) AS longitude,
            CAST(REPLACE(a.COORD_Y_COMUNE, ',', '.') AS DOUBLE) AS latitude,
            a.QUOTA,
            a.METODO,
            ST_Point(
                CAST(REPLACE(a.COORD_X_COMUNE, ',', '.') AS DOUBLE),
                CAST(REPLACE(a.COORD_Y_COMUNE, ',', '.') AS DOUBLE)
            ) AS geometry
        FROM read_csv(
            '{csv_path}',
            header=true,
            auto_detect=true,
            ignore_errors=true,
            quote='{QUOTE}',
            escape='{QUOTE}',
            {_csv_types_clause()}
        ) a
        LEFT JOIN comuni c ON a.CODICE_ISTAT = c.codice_istat
        WHERE a.COORD_X_COMUNE IS NOT NULL
          AND a.COORD_Y_COMUNE IS NOT NULL
    """)

    row_count = con.execute("SELECT COUNT(*) FROM addresses").fetchone()[0]
    print(f"Loaded {row_count:,} addresses with coordinates")

    # Flag out-of-bounds addresses using ISTAT municipal boundaries
    if BOUNDARIES_FILE.exists():
        print("Flagging out-of-bounds addresses using ISTAT boundaries ...")
        con.execute(f"""
            CREATE TABLE boundaries AS
            SELECT codice_istat, geometry
            FROM read_parquet('{BOUNDARIES_FILE}')
        """)

        # Threshold in meters: addresses outside their boundary but within
        # this distance are not flagged as out-of-bounds (geocoding tolerance).
        oob_threshold_m = 110

        con.execute(f"""
            CREATE TABLE addresses_validated AS
            SELECT
                a.*,
                CASE
                    WHEN b.geometry IS NULL THEN NULL
                    WHEN ST_Contains(b.geometry, a.geometry) THEN NULL
                    ELSE ROUND(ST_Distance(b.geometry, a.geometry)::DOUBLE * 111000, 2)
                END AS oob_distance_m,
                CASE
                    WHEN b.geometry IS NULL THEN NULL
                    WHEN ST_Contains(b.geometry, a.geometry) THEN false
                    WHEN ST_Distance(b.geometry, a.geometry)::DOUBLE * 111000 > {oob_threshold_m} THEN true
                    ELSE false
                END AS out_of_bounds
            FROM addresses a
            LEFT JOIN boundaries b ON a.CODICE_ISTAT = b.codice_istat
        """)

        con.execute("DROP TABLE addresses")
        con.execute("ALTER TABLE addresses_validated RENAME TO addresses")

        oob_count = con.execute(
            "SELECT COUNT(*) FROM addresses WHERE out_of_bounds = true"
        ).fetchone()[0]
        total = con.execute("SELECT COUNT(*) FROM addresses").fetchone()[0]
        print(f"Flagged {oob_count:,} out-of-bounds addresses out of {total:,}")
    else:
        print(f"Warning: {BOUNDARIES_FILE} not found, skipping out-of-bounds detection")

    print(f"Writing Parquet to {OUTPUT_FILE} ...")
    con.execute(f"""
        COPY addresses TO '{OUTPUT_FILE}'
        (FORMAT PARQUET, COMPRESSION ZSTD)
    """)

    con.close()

    _validate_row_count(source_path, OUTPUT_FILE)
    return OUTPUT_FILE


def generate_comuni_h3(parquet_path: Path, output_path: Path | None = None) -> Path:
    """Generate comuni-h3.json mapping each comune to its H3 cells.

    Reads the GeoParquet and computes which H3 resolution-5 cells contain
    addresses for each comune. Used by the frontend to load the right tiles.
    """
    if output_path is None:
        output_path = COMUNI_H3_FILE

    import json

    print("Computing H3 cells per comune ...")
    con = duckdb.connect()
    con.execute("INSTALL spatial; LOAD spatial;")
    con.execute("INSTALL h3 FROM community; LOAD h3;")

    result = con.execute(f"""
        SELECT
            CODICE_ISTAT,
            NOME_COMUNE,
            list(DISTINCT h3_latlng_to_cell(latitude, longitude, {H3_RESOLUTION})::BIGINT) as h3_cells
        FROM read_parquet('{parquet_path}')
        WHERE NOME_COMUNE IS NOT NULL
          AND latitude IS NOT NULL
          AND longitude IS NOT NULL
        GROUP BY CODICE_ISTAT, NOME_COMUNE
        ORDER BY CODICE_ISTAT
    """).fetchall()
    con.close()

    comuni_h3 = []
    for codice_istat, nome_comune, h3_cells in result:
        hex_cells = [hex(c)[2:] for c in h3_cells]
        comuni_h3.append(
            {
                "codice_istat": codice_istat,
                "nome_comune": nome_comune,
                "h3_cells": hex_cells,
            }
        )

    with open(output_path, "w", encoding="utf-8") as f:
        json.dump(comuni_h3, f, ensure_ascii=False)

    print(f"Written {len(comuni_h3)} comuni to {output_path}")
    return output_path


def _geoparquet_metadata(extent: tuple[float, float, float, float]) -> str:
    """Build the GeoParquet 1.1 ``geo`` block for the enhanced parquet.

    DuckDB writes a GeoParquet 1.0.0 block on its own, without a ``covering``
    entry, so readers cannot tell that the ``bbox`` struct carries per-row
    bounds they may prune on. Portolan requires 1.1 or later with that
    covering (PTL-DAT-007, PTL-DAT-012). Geometries are points built from the
    coordinates, and the CRS is left absent, which GeoParquet defines as
    OGC:CRS84.
    """
    xmin, ymin, xmax, ymax = extent
    return json.dumps(
        {
            "version": "1.1.0",
            "primary_column": "geometry",
            "columns": {
                "geometry": {
                    "encoding": "WKB",
                    "geometry_types": ["Point"],
                    "bbox": [xmin, ymin, xmax, ymax],
                    "covering": {
                        "bbox": {
                            "xmin": ["bbox", "xmin"],
                            "ymin": ["bbox", "ymin"],
                            "xmax": ["bbox", "xmax"],
                            "ymax": ["bbox", "ymax"],
                        }
                    },
                }
            },
        }
    )


def enhance_parquet(parquet_path: Path) -> None:
    """Add a GeoParquet bbox column and Hilbert-sort the rows in place.

    DuckDB-native replacement for geoparquet-io's add_bbox + sort_hilbert.
    Streams the sort to disk (memory_limit + spill_to_disk) instead of
    materialising the whole table in memory, which reliably OOMed the
    GitHub-hosted runner (16 GB) on 20M rows.

    Writes GeoParquet 1.1 metadata with a bbox covering. Idempotent: running
    it on its own output replaces the bbox column instead of duplicating it.
    """
    print("Enhancing parquet (bbox + Hilbert sort) ...", flush=True)
    con = duckdb.connect()
    con.execute("INSTALL spatial; LOAD spatial;")

    # Bound DuckDB memory so the sort spills to disk instead of OOMing the
    # runner. 4 GB leaves headroom for tippecanoe and the partitioning step.
    con.execute("SET memory_limit='4GB'")
    con.execute("SET preserve_insertion_order=false")

    # First pass: compute global extent for the Hilbert curve bounds.
    extent = con.execute(f"""
        SELECT MIN(longitude), MIN(latitude),
               MAX(longitude), MAX(latitude)
        FROM read_parquet('{parquet_path}')
    """).fetchone()
    if extent[0] is None:
        con.close()
        return
    xmin, ymin, xmax, ymax = extent
    print(
        f"  extent: lon [{xmin:.4f}, {xmax:.4f}], lat [{ymin:.4f}, {ymax:.4f}]",
        flush=True,
    )

    # A previous run already added bbox: drop it so it is rebuilt, not doubled.
    columns = {
        row[0]
        for row in con.execute(
            f"DESCRIBE SELECT * FROM read_parquet('{parquet_path}')"
        ).fetchall()
    }
    exclude = "geometry, bbox" if "bbox" in columns else "geometry"

    # Second pass: stream into a temp file, atomic-rename on success.
    tmp_path = parquet_path.with_suffix(parquet_path.suffix + ".tmp")
    if tmp_path.exists():
        tmp_path.unlink()

    # With automatic GeoParquet conversion off, DuckDB reads the geometry
    # column as the WKB blob it already is, passes it through untouched, and
    # does not append its own 1.0.0 geo block next to the one written here.
    geo_metadata = _geoparquet_metadata(extent).replace("'", "''")
    con.execute("SET enable_geoparquet_conversion = false")
    con.execute(f"""
        COPY (
            SELECT
                * EXCLUDE ({exclude}),
                {{'xmin': longitude, 'ymin': latitude,
                  'xmax': longitude, 'ymax': latitude}} AS bbox,
                geometry
            FROM read_parquet('{parquet_path}')
            ORDER BY ST_Hilbert(
                longitude, latitude,
                {{'min_x': {xmin}, 'min_y': {ymin},
                  'max_x': {xmax}, 'max_y': {ymax}}}::BOX_2D
            )
        ) TO '{tmp_path}' (
            FORMAT PARQUET,
            COMPRESSION ZSTD,
            KV_METADATA {{'geo': '{geo_metadata}'}}
        )
    """)
    con.close()

    shutil.move(str(tmp_path), str(parquet_path))
    print("Parquet enhancement complete", flush=True)


def _clean_tiles_dir(tiles_dir: Path) -> None:
    """Wipe the tiles directory before partitioning.

    geoparquet-io's partition_by_h3 does not remove pre-existing files in
    the destination (verified on 1.1.1 and 1.5.0, with and without
    ``overwrite=True``), so without this step tiles silently retain stale
    data from previous runs (alongside any newly written ones).
    """
    if tiles_dir.exists():
        shutil.rmtree(tiles_dir)
    tiles_dir.mkdir(parents=True, exist_ok=True)


def _validate_tile_row_count(parquet_path: Path, tiles_dir: Path) -> None:
    """Raise if total rows across H3 tiles don't match the source parquet."""
    con = duckdb.connect()
    parquet_count = con.execute(
        f"SELECT COUNT(*) FROM read_parquet('{parquet_path}')"
    ).fetchone()[0]
    tiles_count = con.execute(
        f"SELECT COUNT(*) FROM read_parquet('{tiles_dir}/**/*.parquet')"
    ).fetchone()[0]
    con.close()

    if parquet_count != tiles_count:
        delta = parquet_count - tiles_count
        raise RuntimeError(
            f"Tile row count mismatch: parquet has {parquet_count:,} rows "
            f"but tiles have {tiles_count:,} ({delta:+,} delta). "
            f"This usually means partition_by_h3 left stale files in place."
        )
    print(f"Tile row count check OK: {parquet_count:,} rows in parquet and tiles")


def _run_isolated(target, *args) -> None:
    """Run ``target(*args)`` in a fresh process and raise if it fails."""
    process = multiprocessing.get_context("spawn").Process(target=target, args=args)
    process.start()
    process.join()
    if process.exitcode != 0:
        raise RuntimeError(
            f"{getattr(target, '__name__', target)} failed with exit code {process.exitcode}"
        )


def _partition_by_h3_file(parquet_path: str, tiles_dir: str) -> None:
    """Write one tile per H3 cell, with DuckDB and bounded memory.

    geoparquet-io's partition, both the Table API and the file-based one,
    went past the 16 GB of the GitHub runner on the national file (December
    2026). Here the cell is computed as geoparquet-io computes it, the rows go
    to an intermediate file sorted by cell (the sort spills to disk under
    ``H3_MEMORY_LIMIT``), and each tile is copied out of that file on its
    own, so it can carry the GeoParquet metadata with its own bbox, as the
    tiles on R2 do. The sorted file keeps a cell's rows in few row groups, so
    each copy reads only those.
    """
    tiles = Path(tiles_dir)
    sorted_path = tiles.parent / f".{tiles.name}-by-cell.parquet"
    con = duckdb.connect()
    try:
        con.execute("INSTALL spatial; LOAD spatial;")
        con.execute("INSTALL h3 FROM community; LOAD h3;")
        con.execute(f"SET memory_limit='{H3_MEMORY_LIMIT}'")
        con.execute("SET preserve_insertion_order=false")
        # Geometry passes through as the WKB it already is, and DuckDB adds
        # no geo block of its own next to the one written per tile.
        con.execute("SET enable_geoparquet_conversion = false")
        # Same cell as geoparquet-io's add_h3: the centroid of the geometry,
        # which for these points is the point itself.
        con.execute(f"""
            COPY (
                SELECT *, h3_latlng_to_cell_string(
                    ST_Y(ST_Centroid(ST_GeomFromWKB(geometry))),
                    ST_X(ST_Centroid(ST_GeomFromWKB(geometry))),
                    {H3_RESOLUTION}
                ) AS h3_cell
                FROM read_parquet('{parquet_path}')
                WHERE geometry IS NOT NULL
                ORDER BY h3_cell
            ) TO '{sorted_path}' (FORMAT PARQUET, COMPRESSION ZSTD)
        """)
        cells = con.execute(f"""
            SELECT h3_cell, min(longitude), min(latitude),
                   max(longitude), max(latitude)
            FROM read_parquet('{sorted_path}')
            GROUP BY h3_cell
            ORDER BY h3_cell
        """).fetchall()
        for cell, xmin, ymin, xmax, ymax in cells:
            target = tiles / f"h3_cell={cell}" / f"{cell}.parquet"
            target.parent.mkdir(parents=True, exist_ok=True)
            geo = _geoparquet_metadata((xmin, ymin, xmax, ymax)).replace("'", "''")
            con.execute(f"""
                COPY (
                    SELECT * FROM read_parquet('{sorted_path}')
                    WHERE h3_cell = '{cell}'
                ) TO '{target}' (
                    FORMAT PARQUET,
                    COMPRESSION ZSTD,
                    COMPRESSION_LEVEL 15,
                    KV_METADATA {{'geo': '{geo}'}}
                )
            """)
    finally:
        con.close()
        sorted_path.unlink(missing_ok=True)


def partition_h3_tiles(parquet_path: Path) -> Path:
    """Partition GeoParquet into H3 tiles for nazionale search."""
    print(f"Partitioning into H3 tiles (resolution {H3_RESOLUTION}) ...")
    _clean_tiles_dir(TILES_DIR)
    # In a child process, so it starts with a clean heap instead of inheriting
    # what the earlier steps left allocated.
    _run_isolated(_partition_by_h3_file, str(parquet_path), str(TILES_DIR))

    tile_count = len(list(TILES_DIR.glob("**/*.parquet")))
    print(f"Created {tile_count} H3 tiles in {TILES_DIR}")

    _validate_tile_row_count(parquet_path, TILES_DIR)
    return TILES_DIR


def convert_to_pmtiles(parquet_path: Path) -> Path:
    """Convert GeoParquet to PMTiles for map visualization.

    Uses geoparquet-io's built-in PMTiles support (core since 1.1.0, which
    absorbed the deprecated ``gpio-pmtiles`` plugin). Still shells out to
    tippecanoe, so ``_check_tippecanoe`` must have passed.
    """
    from geoparquet_io.api import ops

    print(f"Converting to PMTiles: {PMTILES_FILE} ...")
    if PMTILES_FILE.exists():
        PMTILES_FILE.unlink()
    ops.create_pmtiles(
        str(parquet_path),
        str(PMTILES_FILE),
        layer="addresses",
        include_cols="ODONIMO,CIVICO,ESPONENTE,CODICE_ISTAT,NOME_COMUNE,oob_distance_m,out_of_bounds",
        verbose=True,
        # Geometries are ST_Point built from coordinates and always valid;
        # skip the ST_MakeValid pass over ~20M rows (gpio-pmtiles had none).
        repair_geometry=False,
    )
    size_mb = PMTILES_FILE.stat().st_size / (1024 * 1024)
    print(f"PMTiles conversion complete ({size_mb:.1f} MB)")
    return PMTILES_FILE


def main(
    force: bool = typer.Option(
        False, "--force", help="Skip freshness check and force re-download"
    ),
    stradario: bool = typer.Option(
        False,
        "--stradario",
        help="Archive the latest stradario release and exit; skip the civici",
    ),
) -> None:
    if stradario:
        if os.environ.get("ANNCSU_FORCE_STRADARIO_FAILURE") == "1":
            raise SystemExit("forced stradario failure")
        archive_latest(STRADARIO, OUTPUT_DIR)
        return

    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    _check_tippecanoe()
    _check_server_available()

    remote_date = get_remote_date()

    if not force and not is_update_needed(remote_date):
        return

    csv_path, zip_bytes = download_and_extract()

    try:
        if remote_date is not None:
            archive_release(zip_bytes, csv_path, remote_date)
        else:
            print("Warning: remote date unknown, the release is not archived")
        parquet_path = csv_to_parquet(csv_path)
        enhance_parquet(parquet_path)
        generate_comuni_h3(parquet_path)
        convert_to_pmtiles(parquet_path)
        partition_h3_tiles(parquet_path)
    finally:
        if csv_path.exists():
            csv_path.unlink()
            print("Cleaned up temporary CSV")

    if remote_date is not None:
        save_remote_date(remote_date)
        print(f"Saved dataset date marker: {remote_date.date()}")

    size_mb = parquet_path.stat().st_size / (1024 * 1024)
    print(f"Done! GeoParquet: {parquet_path} ({size_mb:.1f} MB)")
    if PMTILES_FILE.exists():
        pm_size_mb = PMTILES_FILE.stat().st_size / (1024 * 1024)
        print(f"Done! PMTiles: {PMTILES_FILE} ({pm_size_mb:.1f} MB)")


if __name__ == "__main__":
    typer.run(main)
