"""Per-target inverse endpoints retain one canonical polymorphic relation."""

from __future__ import annotations

import json
from copy import deepcopy
from typing import cast
from uuid import uuid4

import pytest

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError
from mp_crm.records.models import AppliedPublicationStamp
from mp_crm.records.prepared_codec import decode_prepared, encode_prepared, prepared_key
from mp_crm.records.schema_change import plan_changes
from mp_crm.records.schema_plan import identity_digest, source_digest
from mp_crm.relations.graph import RelationGraph
from mp_crm.relations.models import RecordReference, RelationEndpoint


def documents(kind: str = "polymorphic_to_many") -> list[dict[str, object]]:
    return [
        {
            "formatVersion": 2,
            "key": "PolySource",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text"},
                "parents": {
                    "type": "relation_many"
                    if kind == "polymorphic_to_many"
                    else "relation"
                },
            },
            "relations": {
                "parents": {
                    "kind": kind,
                    "sourceField": "parents",
                    "allowedTargets": ["PolyAccount", "PolyContact"],
                    "targetEndpoints": {
                        "PolyAccount": {"key": "sourceItems", "field": "sources"},
                        "PolyContact": {
                            "key": "sourceItems",
                            "field": "relatedSources",
                        },
                    },
                }
            },
        },
        {
            "formatVersion": 2,
            "key": "PolyAccount",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text"},
                "sources": {"type": "relation_many"},
            },
        },
        {
            "formatVersion": 2,
            "key": "PolyContact",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text"},
                "relatedSources": {"type": "relation_many"},
            },
        },
    ]


def relation(document: dict[str, object]) -> dict[str, object]:
    return cast("dict[str, dict[str, object]]", document["relations"])["parents"]


@pytest.mark.parametrize("kind", ["polymorphic_to_one", "polymorphic_to_many"])
def test_each_inverse_binds_to_one_canonical_relation_with_homogeneous_values(
    kind: str,
) -> None:
    source, account, contact = map(parse_definition, documents(kind))
    graph = RelationGraph((source, account, contact))
    bound = graph.get("PolySource", "parents")
    assert graph.endpoint("PolyAccount", "sources") is bound
    assert graph.endpoint("PolyContact", "relatedSources") is bound
    assert graph.all() == (bound,)
    assert bound.spec.inverse_key("PolyAccount") == "sourceItems"
    assert bound.spec.inverse_field("PolyContact") == "relatedSources"
    assert bound.spec.inverse_field("Unknown") is None
    forward = RelationEndpoint(bound, RecordReference("PolySource", uuid4()))
    reverse = RelationEndpoint(
        bound, RecordReference("PolyContact", uuid4()), reverse=True
    )
    assert forward.polymorphic
    assert not reverse.polymorphic
    assert reverse.many
    assert reverse.field == "relatedSources"
    assert reverse.definition is contact


@pytest.mark.parametrize("generation", ["unknown", "", None, True, [], {}])
def test_inverse_generation_rejects_invalid_values(generation: object) -> None:
    raw = documents()
    relation(raw[0])["inverseGeneration"] = generation
    with pytest.raises(DefinitionError, match="inverseGeneration"):
        parse_definition(raw[0])


def test_non_polymorphic_relation_rejects_inverse_generation() -> None:
    raw = documents()[0]
    relation(raw).pop("targetEndpoints")
    relation(raw).pop("allowedTargets")
    relation(raw).update(
        kind="many_to_one",
        target="PolyAccount",
        inverseGeneration="none",
    )
    cast("dict[str, dict[str, object]]", raw["fields"])["parents"] = {
        "type": "relation"
    }
    with pytest.raises(DefinitionError, match="only by polymorphic"):
        parse_definition(raw)


def test_legacy_poly_without_inverse_fields_remains_readable() -> None:
    raw = documents()
    relation(raw[0]).pop("targetEndpoints")
    cast("dict[str, object]", raw[1]["fields"]).pop("sources")
    cast("dict[str, object]", raw[2]["fields"]).pop("relatedSources")
    graph = RelationGraph(tuple(map(parse_definition, raw)))
    bound = graph.get("PolySource", "parents")
    reverse = RelationEndpoint(
        bound, RecordReference("PolyContact", uuid4()), reverse=True
    )
    assert bound.spec.target_endpoints == ()
    assert reverse.field is None
    assert not reverse.polymorphic


@pytest.mark.parametrize(
    "edit",
    [
        {},
        {"key": "sources"},
        {"field": "sources"},
        {"key": "sources", "field": "sources", "extra": True},
        {"key": "bad_key", "field": "sources"},
        {"key": "sources", "field": None},
    ],
)
def test_target_endpoint_requires_only_valid_key_and_field(
    edit: dict[str, object],
) -> None:
    raw = documents()[0]
    relation(raw)["targetEndpoints"] = {"PolyAccount": edit}
    with pytest.raises(DefinitionError):
        parse_definition(raw)


def test_endpoint_target_must_be_in_the_allowlist() -> None:
    raw = documents()[0]
    relation(raw)["targetEndpoints"] = {"Other": {"key": "sources", "field": "sources"}}
    with pytest.raises(DefinitionError, match="allowedTargets"):
        parse_definition(raw)


def test_static_relations_keep_the_legacy_representation() -> None:
    raw = documents()[0]
    definition = relation(raw)
    definition.pop("allowedTargets")
    definition.update(
        kind="many_to_one",
        target="PolyAccount",
        targetKey="sources",
        targetField="sources",
    )
    cast("dict[str, dict[str, object]]", raw["fields"])["parents"]["type"] = "relation"
    with pytest.raises(DefinitionError, match="targetEndpoints"):
        parse_definition(raw)
    definition.pop("targetEndpoints")
    spec = parse_definition(raw).relations[0]
    assert spec.inverse_key("PolyAccount") == "sources"
    assert spec.inverse_field("PolyAccount") == "sources"
    assert spec.inverse_field("PolyContact") is None


def test_endpoint_keys_share_the_target_namespace_with_canonical_relations() -> None:
    raw = documents()
    raw[1]["relations"] = {
        "sourceItems": {
            "kind": "many_to_one",
            "sourceField": "other",
            "target": "PolySource",
        }
    }
    cast("dict[str, object]", raw[1]["fields"])["other"] = {"type": "relation"}
    with pytest.raises(DefinitionError, match="already in use"):
        RelationGraph(tuple(map(parse_definition, raw)))


def test_endpoint_fields_must_be_many_and_cannot_be_reused() -> None:
    raw = documents()
    cast("dict[str, dict[str, object]]", raw[1]["fields"])["sources"]["type"] = (
        "relation"
    )
    with pytest.raises(DefinitionError, match="cardinality"):
        RelationGraph(tuple(map(parse_definition, raw)))


def test_existing_relation_can_add_missing_target_endpoints_without_new_identity() -> (
    None
):
    raw = documents()
    legacy = deepcopy(raw[0])
    relation(legacy).pop("targetEndpoints")
    before = parse_definition(legacy)
    change = plan_changes(before, parse_definition(raw[0]))
    graph = RelationGraph(
        (change.definition, *(parse_definition(item) for item in raw[1:]))
    )
    assert change.definition.id == before.id
    assert change.definition.field("parents").id == before.field("parents").id
    assert (
        graph.get("PolySource", "parents").spec.inverse_field("PolyAccount")
        == "sources"
    )


@pytest.mark.parametrize("edit", ["key", "field", "remove", "target"])
def test_applied_target_endpoint_identity_is_immutable(edit: str) -> None:
    raw = documents()[0]
    before = parse_definition(raw)
    endpoints = cast("dict[str, dict[str, object]]", relation(raw)["targetEndpoints"])
    if edit == "remove":
        endpoints.pop("PolyAccount")
    elif edit == "target":
        relation(raw)["allowedTargets"] = ["PolyContact"]
        endpoints.pop("PolyAccount")
    else:
        endpoints["PolyAccount"][edit] = "renamed"
    with pytest.raises(DefinitionError, match="applied relation"):
        plan_changes(before, parse_definition(raw))


@pytest.mark.parametrize("new_key", [None, "renamed"])
def test_applied_static_inverse_key_cannot_be_removed_or_renamed(
    new_key: str | None,
) -> None:
    raw = documents()[0]
    spec = relation(raw)
    spec.pop("targetEndpoints")
    spec.pop("allowedTargets")
    spec.update(kind="many_to_one", target="PolyAccount", targetKey="sources")
    cast("dict[str, dict[str, object]]", raw["fields"])["parents"]["type"] = "relation"
    before = parse_definition(raw)
    if new_key is None:
        spec.pop("targetKey")
    else:
        spec["targetKey"] = new_key
    with pytest.raises(DefinitionError, match="applied relation"):
        plan_changes(before, parse_definition(raw))


def test_task_context_accepts_only_its_owner_supplied_endpoint_extension() -> None:
    raw = documents()
    task = raw[0]
    task["key"] = "Task"
    task["fields"] = {
        "name": {"type": "short_text"},
        "contexts": {"type": "relation_many"},
    }
    task["relations"] = {
        "contexts": {
            "kind": "polymorphic_to_many",
            "sourceField": "contexts",
            "taskContexts": True,
            "targetEndpoints": {
                "PolyAccount": {"key": "tasks", "field": "sources"},
                "PolyContact": {"key": "tasks", "field": "relatedSources"},
            },
        }
    }
    graph = RelationGraph(tuple(map(parse_definition, raw)))
    assert graph.endpoint("PolyAccount", "sources") is graph.get("Task", "contexts")
    cast("dict[str, dict[str, object]]", task["relations"])["contexts"][
        "allowedTargets"
    ] = ["PolyAccount"]
    with pytest.raises(DefinitionError, match="factory task context"):
        parse_definition(task)


def test_prepared_roundtrip_keeps_all_target_endpoints_and_invalidates_old_format() -> (
    None
):
    catalogue = CalculationCatalogue(tuple(map(parse_definition, documents())))
    stamp = AppliedPublicationStamp(
        1, source_digest(catalogue.definitions), identity_digest(catalogue.definitions)
    )
    payload = encode_prepared(stamp, catalogue)
    restored = decode_prepared(stamp, payload)
    assert restored is not None
    bound = restored.relations.get("PolySource", "parents")
    assert restored.relations.endpoint("PolyAccount", "sources") is bound
    assert restored.relations.endpoint("PolyContact", "relatedSources") is bound
    assert bound.spec.inverse_field("PolyContact") == "relatedSources"
    assert prepared_key(stamp).revision.startswith("8:")
    previous = json.loads(payload)
    previous["format"] = 7
    assert decode_prepared(stamp, json.dumps(previous).encode()) is None
