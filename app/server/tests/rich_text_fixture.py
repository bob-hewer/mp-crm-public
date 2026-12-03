"""Shared document emitted and round-tripped by the real Nuxt UI editor test."""

import json
from pathlib import Path

from mp_crm.core.contracts.value_shapes import is_string_object


def editor_document() -> dict[str, object]:
    path = (
        Path(__file__).resolve().parents[2]
        / "client/tests/fixtures/rich-text-document.json"
    )
    value: object = json.loads(path.read_text(encoding="utf-8"))
    assert is_string_object(value), "Editor fixture must contain a document object"
    return value
