"""Type restoration preserves every other authored byte and source ownership."""

from __future__ import annotations

import asyncio
import json
from typing import TYPE_CHECKING
from unittest.mock import patch

import pytest

from mp_crm.core.configuration.bundle import ConfigurationBundle
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError, VersionConflictError
from mp_crm.records.source_types import field_type_edits
from mp_crm.resources.source_archive import FileSourceArchive
from mp_crm.resources.source_repair import (
    JsonSourceFile,
    load_apply_sources,
    parse_source,
    restore_type_tokens,
)

if TYPE_CHECKING:
    from pathlib import Path


def original() -> bytes:
    return (
        b'{\r\n "formatVersion":2, "key":"RepairExample", "titleField":"name",'
        b'\r\n "fields":{"name":{"type":"short_text","required":true},'
        b' "value":{ "type" : "integer", "hidden":true}},'
        b'\r\n "feedEnabled":false\r\n}\r\n'
    )


@pytest.mark.parametrize("attempt", [b'"date"', b'"unknown"', b"null", b"7", b"{}"])
def test_restore_changes_only_the_type_value(attempt: bytes) -> None:
    before = original()
    installed = parse_definition(parse_source(before))
    candidate = before.replace(b'"integer"', attempt)
    edits = field_type_edits([parse_source(candidate)], [installed])
    assert len(edits) == 1
    assert restore_type_tokens(candidate, edits) == before


def test_restore_missing_type_preserves_other_properties() -> None:
    before = original()
    installed = parse_definition(parse_source(before))
    candidate = before.replace(b'"type" : "integer", ', b"")
    edits = field_type_edits([parse_source(candidate)], [installed])
    restored = restore_type_tokens(candidate, edits)
    assert restored == candidate.replace(b'"value":{ ', b'"value":{"type":"integer", ')
    assert field_type_edits([parse_source(restored)], [installed]) == ()


def test_cli_restores_type_and_accepts_other_edits_in_same_attempt(
    tmp_path: Path,
) -> None:
    before = original()
    installed = parse_definition(parse_source(before))
    candidate = before.replace(b'"integer"', b'"date"').replace(
        b'"hidden":true', b'"hidden":false'
    )
    path = tmp_path / "RepairExample.json"
    path.write_bytes(candidate)
    definitions = load_apply_sources(tmp_path, [installed])
    assert len(definitions) == 1
    assert definitions[0].field("value").type == "integer"
    assert definitions[0].field("value").hidden is False
    assert path.read_bytes() == candidate.replace(b'"date"', b'"integer"')
    assert [item.name for item in tmp_path.iterdir()] == [path.name]


def test_packaged_source_is_rejected_without_repair(tmp_path: Path) -> None:
    before = original()
    installed = parse_definition(parse_source(before))
    candidate = before.replace(b'"integer"', b'"date"')
    path = tmp_path / "RepairExample.json"
    path.write_bytes(candidate)
    with pytest.raises(DefinitionError, match="version-owned migration"):
        load_apply_sources(tmp_path, [installed], protected_root=tmp_path)
    assert path.read_bytes() == candidate


def test_compare_before_replace_retains_concurrent_file_edits(tmp_path: Path) -> None:
    path = tmp_path / "source.json"
    path.write_bytes(original())
    snapshot = JsonSourceFile.read(path)
    concurrent = original().replace(b'"hidden":true', b'"hidden":false')
    path.write_bytes(concurrent)
    with pytest.raises(VersionConflictError, match="source changed"):
        snapshot.replace(original())
    assert path.read_bytes() == concurrent
    assert [item.name for item in tmp_path.iterdir()] == [path.name]


def test_compare_detects_another_file_with_identical_bytes(tmp_path: Path) -> None:
    path = tmp_path / "source.json"
    path.write_bytes(original())
    snapshot = JsonSourceFile.read(path)
    another = tmp_path / "replacement.json"
    another.write_bytes(original())
    another.replace(path)
    with pytest.raises(VersionConflictError):
        snapshot.replace(original())
    assert path.read_bytes() == original()


def test_failed_repair_flush_preserves_original_and_cleans_temporary_file(
    tmp_path: Path,
) -> None:
    path = tmp_path / "source.json"
    before = original().replace(b'"integer"', b'"date"')
    path.write_bytes(before)
    snapshot = JsonSourceFile.read(path)
    with (
        patch("mp_crm.resources.source_repair.os.fsync", side_effect=OSError("flush")),
        pytest.raises(OSError, match="flush"),
    ):
        snapshot.replace(original())
    assert path.read_bytes() == before
    assert [item.name for item in tmp_path.iterdir()] == [path.name]


@pytest.mark.parametrize(
    "raw", [b'{"x":1,"x":2}', b"{", b'{"x":NaN}', "{}".encode("utf-16")]
)
def test_ambiguous_or_invalid_sources_never_repair(raw: bytes, tmp_path: Path) -> None:
    path = tmp_path / "source.json"
    path.write_bytes(raw)
    with pytest.raises(DefinitionError):
        JsonSourceFile.read(path)
    assert path.read_bytes() == raw


def test_duplicate_objects_are_rejected_before_repair(tmp_path: Path) -> None:
    installed = parse_definition(parse_source(original()))
    candidate = original().replace(b'"integer"', b'"date"')
    for name in ("first.json", "second.json"):
        (tmp_path / name).write_bytes(candidate)
    with pytest.raises(DefinitionError, match="duplicate object"):
        load_apply_sources(tmp_path, [installed])
    assert all(path.read_bytes() == candidate for path in tmp_path.iterdir())


def test_editable_fields_restore_applied_type_and_keep_other_edits(
    tmp_path: Path,
) -> None:
    document = json.loads(original())
    payload: dict[str, object] = {
        "formatVersion": 3,
        "entities": [document],
        "layouts": [],
        "navigation": None,
        "translations": {},
        "catalogs": [],
        "pipelines": [],
    }
    installed = ConfigurationBundle.parse(payload, installed=True)
    store = FileSourceArchive(tmp_path)
    asyncio.run(store.recover(installed))
    path = tmp_path / "metadata/objects/RepairExample/fields.json"
    fields = json.loads(path.read_bytes())
    fields["value"].update(type="unknown_type", hidden=False)
    path.write_text(json.dumps(fields))
    candidate, repairs = asyncio.run(store.read(installed))
    assert repairs
    assert candidate.digest != installed.digest
    assert json.loads(path.read_bytes())["value"] == {
        "type": "integer",
        "hidden": False,
    }
