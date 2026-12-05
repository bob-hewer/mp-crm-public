"""Inverse description keys share the existing canonical relation identity."""

from __future__ import annotations

import json
from dataclasses import replace
from typing import cast
from unittest.mock import patch

import pytest

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.orm.relations.tables import relation_table_name
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError, ValueValidationError
from mp_crm.records.models import AppliedPublicationStamp
from mp_crm.records.prepared_codec import (
    decode_prepared,
    encode_prepared,
    prepared_key,
)
from mp_crm.records.schema_change import plan_changes
from mp_crm.records.schema_plan import identity_digest, source_digest
from mp_crm.relations.graph import RelationGraph
from tests.test_prepared_metadata import prepared_fixture

SOURCE = "SideOrder"
TARGET = "SideContact"
RELATION = "contact"
SOURCE_FIELD = "primaryContact"
TARGET_FIELD = "purchases"


def mapping(value: object) -> dict[str, object]:
    assert isinstance(value, dict)
    return cast("dict[str, object]", value)


def relation_documents(*, inverse_field: bool = True) -> list[dict[str, object]]:
    return [
        {
            "formatVersion": 2,
            "key": SOURCE,
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text", "required": True},
                SOURCE_FIELD: {"type": "relation"},
            },
            "relations": {
                RELATION: {
                    "kind": "many_to_one",
                    "sourceField": SOURCE_FIELD,
                    "target": TARGET,
                    "targetKey": "orders",
                    **({"targetField": TARGET_FIELD} if inverse_field else {}),
                }
            },
        },
        {
            "formatVersion": 2,
            "key": TARGET,
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text", "required": True},
                **({TARGET_FIELD: {"type": "relation_many"}} if inverse_field else {}),
            },
        },
    ]


@pytest.mark.parametrize("inverse_field", [True, False])
def test_target_key_describes_one_relation_without_an_api_alias(
    *,
    inverse_field: bool,
) -> None:
    source, target = map(
        parse_definition, relation_documents(inverse_field=inverse_field)
    )
    graph = RelationGraph((source, target))
    relation = graph.get(SOURCE, RELATION)
    assert relation.spec.target_key == "orders"
    assert graph.all() == (relation,)
    assert graph.endpoint(SOURCE, SOURCE_FIELD) is relation
    if inverse_field:
        assert graph.endpoint(TARGET, TARGET_FIELD) is relation
    assert target.relations == ()
    assert "targetKey" not in target.snapshot
    assert json.loads(source.snapshot)["relations"][RELATION]["targetKey"] == "orders"
    with pytest.raises(ValueValidationError, match="Unknown or archived relation"):
        graph.get(TARGET, "orders")


def test_legacy_relation_keeps_its_existing_shape_and_identity() -> None:
    raw = relation_documents()
    mapping(mapping(raw[0]["relations"])[RELATION]).pop("targetKey")
    source, target = map(parse_definition, raw)
    relation = RelationGraph((source, target)).get(SOURCE, RELATION)
    assert relation.spec.target_key is None
    assert "targetKey" not in source.snapshot
    changed = plan_changes(source, parse_definition(relation_documents()[0])).definition
    renamed = RelationGraph((changed, target)).get(SOURCE, RELATION)
    assert renamed.id == relation.id
    assert relation_table_name(renamed) == relation_table_name(relation)
    assert changed.field(SOURCE_FIELD).id == source.field(SOURCE_FIELD).id


@pytest.mark.parametrize("target_key", [None, "customerOrders"])
def test_applied_inverse_key_cannot_be_changed_or_removed(
    target_key: str | None,
) -> None:
    raw = relation_documents()
    source = parse_definition(raw[0])
    if target_key is None:
        mapping(mapping(raw[0]["relations"])[RELATION]).pop("targetKey")
    else:
        mapping(mapping(raw[0]["relations"])[RELATION])["targetKey"] = target_key
    with pytest.raises(DefinitionError, match="applied relation"):
        plan_changes(source, parse_definition(raw[0]))


@pytest.mark.parametrize("target_key", ["", "Orders", "order_items", "x" * 64, 1, True])
def test_invalid_explicit_inverse_keys_are_rejected(target_key: object) -> None:
    raw = relation_documents()[0]
    mapping(mapping(raw["relations"])[RELATION])["targetKey"] = target_key
    with pytest.raises(DefinitionError, match="Invalid relation entity or field key"):
        parse_definition(raw)


@pytest.mark.parametrize("kind", ["polymorphic_to_one", "polymorphic_to_many"])
@pytest.mark.parametrize("target_key", ["orders", None])
def test_polymorphic_relations_reject_inverse_description_keys(
    kind: str, target_key: str | None
) -> None:
    raw = relation_documents(inverse_field=False)[0]
    relation = mapping(mapping(raw["relations"])[RELATION])
    relation.pop("target")
    relation.update(kind=kind, allowedTargets=[TARGET], targetKey=target_key)
    mapping(mapping(raw["fields"])[SOURCE_FIELD])["type"] = (
        "relation_many" if kind == "polymorphic_to_many" else "relation"
    )
    with pytest.raises(DefinitionError, match=r"Polymorphic relation.*targetKey"):
        parse_definition(raw)


@pytest.mark.parametrize("collision", ["outgoing", "inverse", "archived"])
def test_explicit_inverse_keys_reserve_the_target_relation_namespace(
    collision: str,
) -> None:
    raw = relation_documents()
    if collision == "outgoing":
        mapping(raw[1]["fields"])["other"] = {"type": "relation"}
        raw[1]["relations"] = {
            "orders": {"kind": "many_to_one", "sourceField": "other", "target": SOURCE}
        }
    else:
        other = relation_documents(inverse_field=False)[0]
        other["key"] = "SideOtherOrder"
        if collision == "archived":
            mapping(mapping(other["relations"])[RELATION])["archived"] = True
            mapping(mapping(other["fields"])[SOURCE_FIELD])["archived"] = True
        raw.append(other)
    with pytest.raises(DefinitionError, match=r"Relation key.*already in use"):
        RelationGraph(tuple(map(parse_definition, raw)))


def test_legacy_inverse_field_fallback_does_not_claim_an_explicit_key() -> None:
    raw = relation_documents()
    mapping(mapping(raw[0]["relations"])[RELATION]).pop("targetKey")
    mapping(raw[1]["fields"])["other"] = {"type": "relation"}
    raw[1]["relations"] = {
        TARGET_FIELD: {"kind": "many_to_one", "sourceField": "other", "target": SOURCE}
    }
    graph = RelationGraph(tuple(map(parse_definition, raw)))
    assert graph.endpoint(TARGET, TARGET_FIELD) is graph.get(SOURCE, RELATION)
    assert graph.get(TARGET, TARGET_FIELD).spec.source_field == "other"


def test_prepared_roundtrip_preserves_inverse_key_and_shared_endpoint() -> None:
    original = CalculationCatalogue(tuple(map(parse_definition, relation_documents())))
    stamp = AppliedPublicationStamp(
        1, source_digest(original.definitions), identity_digest(original.definitions)
    )
    payload = encode_prepared(stamp, original)
    with (
        patch.object(CalculationCatalogue, "__init__", side_effect=AssertionError),
        patch.object(RelationGraph, "__init__", side_effect=AssertionError),
        patch(
            "mp_crm.records.definitions.parse_definition", side_effect=AssertionError
        ),
    ):
        restored = decode_prepared(stamp, payload)
    assert restored is not None
    relation = restored.relations.get(SOURCE, RELATION)
    assert relation.spec.target_key == "orders"
    assert restored.relations.endpoint(TARGET, TARGET_FIELD) is relation
    assert relation.id == original.relations.get(SOURCE, RELATION).id


def test_native_relation_extension_invalidates_prepared_format_seven() -> None:
    stamp, catalogue = prepared_fixture()
    old_key = replace(
        prepared_key(stamp),
        revision=f"7:{stamp.generation}:{stamp.source_revision}:{stamp.identity_revision}",
    )
    assert prepared_key(stamp).revision.startswith("8:")
    assert prepared_key(stamp) != old_key
    previous = json.loads(encode_prepared(stamp, catalogue))
    previous.update(format=7, revision=old_key.revision)
    assert decode_prepared(stamp, json.dumps(previous).encode()) is None
