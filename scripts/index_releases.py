# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""Say which release folders of the geocoding index to delete from R2.

Usage:
    rclone lsf --dirs-only r2:anncsu-data/indirizzi-index/ \\
        | uv run scripts/index_releases.py prune --current 2026-11-02

Reads folder names, one per line as `rclone lsf --dirs-only` prints them, and
prints the ones to delete, one per line. A dated folder (YYYY-MM-DD) is kept
if it is the current release or one of the two newest; every other dated
folder is printed. Names that are not dates are never printed, so a stray
folder under the collection is left alone. An empty listing prints nothing
and exits 0: on a first publication the bucket has no index folder yet.
"""

import argparse
import re
import sys
from datetime import date


DATE_NAME = re.compile(r"\d{4}-\d{2}-\d{2}")


def parse_folder(line: str) -> str | None:
    """The folder name if the line is a valid YYYY-MM-DD date, else None."""
    name = line.strip().rstrip("/")
    # fromisoformat also accepts 20261102 and 2026-W53-1 on newer Pythons.
    if not DATE_NAME.fullmatch(name):
        return None
    try:
        date.fromisoformat(name)
    except ValueError:
        return None
    return name


def folders_to_delete(lines: list[str], current: str) -> list[str]:
    dated = sorted({n for n in map(parse_folder, lines) if n})
    keep = set(dated[-2:]) | {current}
    return [n for n in dated if n not in keep]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = parser.add_subparsers(dest="command", required=True)
    prune = sub.add_parser("prune", help="print the release folders to delete")
    prune.add_argument("--current", required=True, help="release being published, YYYY-MM-DD")
    args = parser.parse_args(argv)

    if parse_folder(args.current) is None:
        parser.error(f"--current must be a date YYYY-MM-DD, got {args.current!r}")

    for name in folders_to_delete(sys.stdin.read().splitlines(), args.current):
        print(name)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
