"""Opt-in native text search indexes preserve the legacy metadata contract."""

from __future__ import annotations

import json
from dataclasses import replace
from typing import cast

import pytest
from sqlalchemy.dialects.postgresql import dialect
from sqlalchemy.schema import CreateIndex

from mp_crm.core.cache.applied_domain import applied_domain
from mp_crm.core.cache.metadata_snapshot import (
    decode_metadata_snapshot,
    encode_metadata_snapshot,
)
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError
from mp_crm.records.index_definitions import parse_indexes
from mp_crm.records.models import AppliedPublicationStamp
from mp_crm.records.storage import record_table
from tests.test_calculations_metadata import scalar_document


def document(method: object = "gin_trgm") -> dict[str, object]:
    result = scalar_document()
    fields = cast("dict[str, object]", result["fields"])
    fields["notes"] = {"type": "long_text"}
    fields["website"] = {"type": "url"}
    result["indexes"] = [
        {"key": "search", "fields": ["name", "notes", "website"], "method": method}
    ]
    return result


def test_legacy_btree_snapshot_and_native_ddl_do_not_gain_method_defaults() -> None:
    raw = scalar_document()
    raw["indexes"] = [{"key": "nameIndex", "fields": ["name"], "unique": True}]
    legacy = parse_definition(raw)
    assert legacy.indexes[0].method == "btree"
    assert json.loads(legacy.snapshot)["indexes"] == raw["indexes"]
    assert str(
        CreateIndex(next(iter(record_table(legacy).indexes))).compile(dialect=dialect())
    ) == ('CREATE UNIQUE INDEX "ix_CalcScalar_nameIndex" ON "record_CalcScalar" (name)')
    raw["indexes"] = [
        {"key": "nameIndex", "fields": ["name"], "unique": True, "method": "btree"}
    ]
    explicit = parse_definition(raw)
    assert legacy.indexes == explicit.indexes
    assert str(
        CreateIndex(next(iter(record_table(explicit).indexes))).compile(
            dialect=dialect()
        )
    ) == (
        str(
            CreateIndex(next(iter(record_table(legacy).indexes))).compile(
                dialect=dialect()
            )
        )
    )


def test_native_text_gin_uses_public_qualified_operator_classes() -> None:
    definition = parse_definition(document())
    assert definition.indexes[0].method == "gin_trgm"
    assert not definition.indexes[0].unique
    ddl = str(
        CreateIndex(next(iter(record_table(definition).indexes))).compile(
            dialect=dialect()
        )
    )
    assert (
        "USING gin (name public.gin_trgm_ops, notes public.gin_trgm_ops, "
        "website public.gin_trgm_ops)" in ddl
    )


def test_inactive_metadata_codec_preserves_method_and_rejects_previous_source() -> None:
    # Applied Registry definitions are restored from their canonical snapshot,
    # rather than an authoring document's incidental field insertion order.
    old = parse_definition(json.loads(parse_definition(document("btree")).snapshot))
    old_domain = applied_domain((old,))
    old_stamp = AppliedPublicationStamp(
        1, old_domain.source_revision, old_domain.identity_revision
    )
    old_payload = encode_metadata_snapshot("applied", old_stamp, old_domain)
    requested = parse_definition(document())
    new_domain = applied_domain(
        (replace(old, indexes=requested.indexes, snapshot=requested.snapshot),)
    )
    new_stamp = AppliedPublicationStamp(
        2, new_domain.source_revision, new_domain.identity_revision
    )
    assert old_stamp.source_revision != new_stamp.source_revision
    assert old_stamp.identity_revision == new_stamp.identity_revision
    assert decode_metadata_snapshot(old_payload, "applied", new_stamp) is None
    restored = decode_metadata_snapshot(
        encode_metadata_snapshot("applied", new_stamp, new_domain), "applied", new_stamp
    )
    assert restored == new_domain
    assert restored is not None
    assert restored.definitions[0].indexes[0].method == "gin_trgm"


@pytest.mark.parametrize("method", [None, "hash", "gin", True, 1, {}, []])
def test_unknown_index_methods_are_rejected(method: object) -> None:
    with pytest.raises(DefinitionError, match="method"):
        parse_definition(document(method))


def test_unique_trigram_index_is_rejected() -> None:
    raw = document()
    indexes = cast("list[dict[str, object]]", raw["indexes"])
    indexes[0]["unique"] = True
    with pytest.raises(
        DefinitionError, match="cannot enforce uniqueness for name, notes, website"
    ):
        parse_definition(raw)


@pytest.mark.parametrize(
    "field_type",
    [
        "integer",
        "boolean",
        "currency",
        "date",
        "rich_text",
        "image",
        "string_array",
        "relation",
        "enum",
    ],
)
def test_trigram_rejects_unsupported_native_storage(field_type: str) -> None:
    field = replace(parse_definition(scalar_document()).field("name"), type=field_type)
    with pytest.raises(DefinitionError):
        parse_indexes(
            [{"key": "search", "fields": ["name"], "method": "gin_trgm"}], (field,)
        )


def test_trigram_rejects_archived_and_computed_text() -> None:
    plain = parse_definition(scalar_document()).field("name")
    with pytest.raises(DefinitionError):
        parse_indexes(
            [{"key": "search", "fields": ["name"], "method": "gin_trgm"}],
            (replace(plain, archived=True),),
        )
    computed = parse_definition(
        scalar_document({"enabled": True, "expression": "quantity * price"})
    ).field("total")
    with pytest.raises(DefinitionError):
        parse_indexes(
            [{"key": "search", "fields": ["total"], "method": "gin_trgm"}],
            (replace(computed, type="long_text"),),
        )
