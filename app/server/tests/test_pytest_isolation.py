"""Regression coverage for pytest's external per-process temporary directory."""

import shutil
from pathlib import Path

from tests.conftest import allocate_basetemp


def test_automatic_basetemp_is_unique_and_external(tmp_path: Path) -> None:
    """Independent allocations retain separate external temporary roots."""
    runtime_parent = tmp_path / "allocated-runtime"
    first_basetemp = allocate_basetemp(runtime_parent)
    second_basetemp: Path | None = None
    try:
        sentinel = first_basetemp / "still-present-after-second-run"
        sentinel.write_text("keep", encoding="utf-8")
        second_basetemp = allocate_basetemp(runtime_parent)

        assert first_basetemp != second_basetemp
        assert first_basetemp.is_relative_to(Path(__file__).parents[1]) is False
        assert second_basetemp.is_relative_to(Path(__file__).parents[1]) is False
        assert first_basetemp.parent == runtime_parent
        assert second_basetemp.parent == runtime_parent
        assert sentinel.is_file()
    finally:
        shutil.rmtree(first_basetemp)
        if second_basetemp is not None:
            shutil.rmtree(second_basetemp)
