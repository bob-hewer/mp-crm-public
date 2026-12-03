"""Read an explicit layouts directory alongside entity authoring files."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING

from mp_crm.records.errors import fail_definition

MAX_LAYOUT_FILES = 1000
MAX_LAYOUT_BYTES = 131072


if TYPE_CHECKING:
    from pathlib import Path


def load_layout_sources(source: Path) -> list[object]:
    directory = source / "layouts"
    if not directory.exists():
        return []
    if not directory.is_dir() or directory.is_symlink():
        fail_definition("layouts must be an ordinary directory")
    paths = sorted(directory.rglob("*.json"))
    if len(paths) > MAX_LAYOUT_FILES:
        fail_definition("Too many layout documents")
    result: list[object] = []
    for path in paths:
        if path.is_symlink() or not path.resolve().is_relative_to(directory.resolve()):
            fail_definition("Layout source cannot escape its explicit directory")
        if path.stat().st_size > MAX_LAYOUT_BYTES:
            fail_definition("Layout document exceeds the size limit")
        try:
            result.append(json.loads(path.read_text(encoding="utf-8")))
        except (OSError, UnicodeError, json.JSONDecodeError):
            fail_definition("Cannot read a valid layout JSON document")
    return result
