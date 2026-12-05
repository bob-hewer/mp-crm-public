"""Regression coverage for the standalone pytest isolation verification script."""

import os
import subprocess
import sys
from pathlib import Path

import pytest


def test_inherited_basetemp_does_not_affect_probe_processes(tmp_path: Path) -> None:
    """The script removes inherited PYTEST_ADDOPTS only for its child probes."""
    script_path = Path(__file__).parents[1] / "scripts" / "verify_pytest_isolation.py"
    if not script_path.is_file():
        pytest.skip("the development image intentionally excludes standalone scripts")
    foreign_basetemp = tmp_path / "foreign-basetemp"
    foreign_basetemp.mkdir()
    owner_file = foreign_basetemp / "owner-file.txt"
    owner_file.write_text("keep", encoding="utf-8")
    environment = os.environ | {"PYTEST_ADDOPTS": f"--basetemp={foreign_basetemp}"}

    result = subprocess.run(  # noqa: S603 -- fixed local interpreter and script.
        [sys.executable, str(script_path)],
        cwd=Path(__file__).parents[1],
        env=environment,
        check=False,
        capture_output=True,
        text=True,
        timeout=60,
    )

    assert result.returncode == 0, result.stderr
    assert owner_file.read_text(encoding="utf-8") == "keep"
