# /// script
# requires-python = ">=3.11"
# dependencies = [
#     "pytest",
# ]
# ///
"""Tests for index_releases.py, which picks the index release folders to delete.

Usage:
    uv run scripts/test_index_releases.py

The workflow pipes `rclone lsf --dirs-only` into the script and purges what it
prints. A wrong answer here deletes published data, so the cases below pin
what must never be deleted: the current release, the previous one, and
anything that is not a dated folder.
"""

import subprocess
import sys
from pathlib import Path

import pytest

from index_releases import folders_to_delete


def test_empty_listing_deletes_nothing():
    # First publication: R2 has no index folder, rclone prints nothing.
    assert folders_to_delete([], "2026-11-02") == []


def test_blank_lines_are_ignored():
    assert folders_to_delete(["", "\n", "  "], "2026-11-02") == []


@pytest.mark.parametrize(
    "listing",
    [["2026-11-02/"], ["2026-10-05/", "2026-11-02/"]],
)
def test_one_or_two_folders_delete_nothing(listing):
    assert folders_to_delete(listing, "2026-11-02") == []


def test_three_folders_delete_the_oldest():
    listing = ["2026-09-07/", "2026-10-05/", "2026-11-02/"]
    assert folders_to_delete(listing, "2026-11-02") == ["2026-09-07"]


def test_unsorted_input_is_handled():
    listing = ["2026-11-02/", "2026-08-03/", "2026-10-05/", "2026-09-07/"]
    assert folders_to_delete(listing, "2026-11-02") == ["2026-08-03", "2026-09-07"]


def test_current_is_kept_even_when_a_newer_folder_exists():
    # A re-run of an older release while a newer one is already published.
    listing = ["2026-08-03/", "2026-09-07/", "2026-10-05/", "2026-11-02/"]
    deleted = folders_to_delete(listing, "2026-08-03")
    assert "2026-08-03" not in deleted
    # The newest two (11-02 and 10-05) stay as well; only 09-07 goes.
    assert deleted == ["2026-09-07"]


def test_current_missing_from_the_listing_is_still_safe():
    # The listing is taken after the copy, but a stale listing must not
    # make the script delete more than the rule allows.
    listing = ["2026-08-03/", "2026-09-07/", "2026-10-05/"]
    assert folders_to_delete(listing, "2026-11-02") == ["2026-08-03"]


def test_names_that_are_not_dates_are_ignored():
    listing = ["2026-09-07/", "2026-10-05/", "2026-11-02/", "latest/", "tmp", "2026-13-45/", "20261102/", "2026-W53-1/"]
    assert folders_to_delete(listing, "2026-11-02") == ["2026-09-07"]


def test_trailing_slashes_are_optional():
    assert folders_to_delete(["2026-09-07", "2026-10-05/", "2026-11-02"], "2026-11-02") == ["2026-09-07"]


def test_cli_prints_one_folder_per_line():
    script = Path(__file__).with_name("index_releases.py")
    result = subprocess.run(
        [sys.executable, str(script), "prune", "--current", "2026-11-02"],
        input="2026-08-03/\n2026-09-07/\n2026-10-05/\n2026-11-02/\n",
        capture_output=True,
        text=True,
        check=True,
    )
    assert result.stdout == "2026-08-03\n2026-09-07\n"


def test_cli_with_empty_stdin_prints_nothing_and_succeeds():
    script = Path(__file__).with_name("index_releases.py")
    result = subprocess.run(
        [sys.executable, str(script), "prune", "--current", "2026-11-02"],
        input="",
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0
    assert result.stdout == ""


def test_cli_rejects_a_current_that_is_not_a_date():
    script = Path(__file__).with_name("index_releases.py")
    result = subprocess.run(
        [sys.executable, str(script), "prune", "--current", "latest"],
        input="2026-11-02/\n",
        capture_output=True,
        text=True,
    )
    assert result.returncode != 0
    assert result.stdout == ""


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, "-v"]))
