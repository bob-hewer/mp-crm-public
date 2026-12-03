"""Contract publication covers the executable browser program, not just examples."""

import json
import runpy
from pathlib import Path
from typing import TYPE_CHECKING, cast

if TYPE_CHECKING:
    from collections.abc import Callable


def test_browser_predicate_program_is_current() -> None:
    script = Path(__file__).resolve().parents[1] / "scripts" / "export_predicates.py"
    exporter = runpy.run_path(str(script))
    source = cast("Callable[[], str]", exporter["source"])
    target = cast("Path", exporter["TARGET"])
    assert json.loads(target.read_text(encoding="utf-8")) == json.loads(source())
