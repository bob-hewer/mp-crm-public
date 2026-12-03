"""Probe the basetemp selected by a standalone pytest process."""

import os
from pathlib import Path

import pytest


def test_records_actual_basetemp(tmp_path: Path) -> None:
    """Persist the pytest-selected basetemp after checking it is external."""
    evidence_path = os.environ.get("PYTEST_BASETEMP_EVIDENCE")
    if evidence_path is None:
        pytest.skip("the standalone isolation script supplies evidence storage")
    basetemp = tmp_path.parent

    assert basetemp.is_relative_to(Path(__file__).parents[1]) is False
    Path(evidence_path).write_text(str(basetemp), encoding="utf-8")
