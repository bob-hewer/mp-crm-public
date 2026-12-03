"""Deterministic inverse backfill preserves authored names and identities."""

import json
from dataclasses import replace
from typing import cast

import pytest

from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError
from mp_crm.records.models import ObjectDefinition
from mp_crm.records.polymorphic_inverses import (
    inverse_field_labels,
    inverse_names,
    retire_polymorphic_inverses,
    with_inverse_labels,
    with_polymorphic_inverses,
)
from mp_crm.records.removals import SchemaRemovals
from mp_crm.records.schema_plan import prepare_plan
from mp_crm.records.system_catalogue import SystemCatalogue
from mp_crm.relations.graph import RelationGraph


def document(key: str, **fields: object) -> dict[str, object]:
    return {
        "formatVersion": 2,
        "key": key,
        "titleField": "name",
        "fields": {"name": {"type": "short_text"}, **fields},
    }


def documents(*, archived: bool = False) -> tuple[ObjectDefinition, ...]:
    source = document("ServiceItem", context={"type": "relation"})
    source["relations"] = {
        "context": {
            "kind": "polymorphic_to_one",
            "sourceField": "context",
            "allowedTargets": ["Order", "Project"],
            **({"archived": True} if archived else {}),
        }
    }
    if archived:
        cast("dict[str, object]", source["fields"])["context"] = {
            "type": "relation",
            "archived": True,
        }
    return tuple(
        parse_definition(item)
        for item in (source, document("Order"), document("Project"))
    )


def test_backfill_creates_both_target_endpoints_without_replacing_identities() -> None:
    before = documents()
    after = with_polymorphic_inverses(before)
    original = RelationGraph(before).get("ServiceItem", "context")
    graph = RelationGraph(after)
    current = graph.get("ServiceItem", "context")
    assert current.id == original.id
    for definition, previous in zip(after, before, strict=True):
        assert definition.id == previous.id
        assert definition.field("name").id == previous.field("name").id
    assert current.spec.inverse_key("Order") == "serviceItems"
    assert current.spec.inverse_field("Project") == "serviceItems"
    assert graph.endpoint("Order", "serviceItems").id == current.id
    assert graph.endpoint("Project", "serviceItems").id == current.id
    assert with_polymorphic_inverses(after) == after
    assert inverse_field_labels(after, before) == {
        "Order": {"serviceItems": "Service Items"},
        "Project": {"serviceItems": "Service Items"},
    }


def test_generic_polymorphic_link_can_omit_automatic_inverse() -> None:
    raw = json.loads(documents()[0].snapshot)
    raw["relations"]["context"]["inverseGeneration"] = "none"
    before = (parse_definition(raw), *documents()[1:])
    compiled = with_polymorphic_inverses(before)
    assert compiled == before
    graph = RelationGraph(compiled)
    relation = graph.get("ServiceItem", "context")
    assert relation.spec.inverse_generation == "none"
    assert relation.spec.target_endpoints == ()
    assert graph.endpoint("ServiceItem", "context") is relation


def test_applied_task_inverses_retire_with_exact_certificate() -> None:
    task = document("Task", contexts={"type": "relation_many"})
    task["relations"] = {
        "contexts": {
            "kind": "polymorphic_to_many",
            "sourceField": "contexts",
            "taskContexts": True,
        }
    }
    legacy = tuple(
        parse_definition(raw)
        for raw in (
            task,
            document("Artist"),
            document("Order"),
            document("Project"),
        )
    )
    applied = with_polymorphic_inverses(legacy)
    source = json.loads(applied[0].snapshot)
    source["relations"]["contexts"]["inverseGeneration"] = "none"
    task_candidate = parse_definition(source)
    candidate = (
        replace(
            task_candidate,
            id=applied[0].id,
            fields=tuple(
                replace(field, id=applied[0].field(field.key).id)
                for field in task_candidate.fields
            ),
        ),
        *applied[1:],
    )
    retired, ids = retire_polymorphic_inverses(
        candidate,
        {item.key: item for item in applied},
    )
    assert ids == frozenset(item.field("tasks").id for item in applied[1:])
    assert (
        with_polymorphic_inverses(retired, {item.key: item for item in applied})
        == retired
    )
    relation = RelationGraph(retired).get("Task", "contexts")
    assert relation.id == RelationGraph(applied).get("Task", "contexts").id
    assert relation.spec.target_endpoints == ()
    assert {item.key for item in relation.targets} == {item.key for item in applied[1:]}
    assert all(
        "tasks" not in {field.key for field in definition.fields}
        for definition in retired[1:]
    )
    with pytest.raises(DefinitionError, match="certificate"):
        prepare_plan(applied, retired, set(), SystemCatalogue(()))
    plan = prepare_plan(
        applied,
        retired,
        set(),
        SystemCatalogue(()),
        removals=SchemaRemovals(inverse_fields=ids),
    )
    assert not plan.removed
    assert all(
        change.definition.key != "Task" or not change.deletions
        for change in plan.changes
    )
    assert sum(len(change.deletions) for change in plan.changes) == len(ids)
    assert all(
        item.field("name").id == previous.field("name").id
        for item, previous in zip(retired, applied, strict=True)
    )
    assert retire_polymorphic_inverses(
        retired,
        {item.key: item for item in retired},
    ) == (retired, frozenset())


def test_backfill_reserves_custom_fields_tombstones_and_relation_aliases() -> None:
    source, order, project = documents()
    raw = json.loads(order.snapshot)
    raw["fields"]["serviceItems"] = {"type": "short_text"}
    raw["fields"]["serviceItems2"] = {
        "type": "short_text",
        "archived": True,
        "deleted": True,
    }
    other = document("Other", orders={"type": "relation_many"})
    other["relations"] = {
        "orders": {
            "kind": "many_to_many",
            "sourceField": "orders",
            "target": "Order",
            "targetKey": "serviceItems",
        }
    }
    upgraded = with_polymorphic_inverses(
        (source, parse_definition(raw), project, parse_definition(other))
    )
    relation = RelationGraph(upgraded).get("ServiceItem", "context")
    assert relation.spec.inverse_key("Order") == "serviceItems2"
    assert relation.spec.inverse_field("Order") == "serviceItems3"
    assert relation.spec.inverse_field("Project") == "serviceItems"


def test_backfill_keeps_explicit_endpoint_and_archives_new_fields_with_relation() -> (
    None
):
    before = documents(archived=True)
    upgraded = with_polymorphic_inverses(before)
    assert upgraded[1].field("serviceItems").archived
    raw = json.loads(upgraded[0].snapshot)
    raw["relations"]["context"]["targetEndpoints"]["Order"]["key"] = "customItems"
    custom = (parse_definition(raw), *upgraded[1:])
    assert with_polymorphic_inverses(custom) == custom


def test_self_relation_allocates_distinct_source_and_inverse_fields() -> None:
    source = document("ServiceItem", serviceItems={"type": "relation_many"})
    source["relations"] = {
        "serviceItems": {
            "kind": "polymorphic_to_many",
            "sourceField": "serviceItems",
            "allowedTargets": ["ServiceItem"],
        }
    }
    upgraded = with_polymorphic_inverses((parse_definition(source),))
    relation = RelationGraph(upgraded).get("ServiceItem", "serviceItems")
    assert relation.spec.inverse_field("ServiceItem") == "serviceItems2"
    assert relation.spec.inverse_key("ServiceItem") == "serviceItems2"


def test_archived_legacy_relation_can_add_archived_inverse_fields() -> None:
    before = documents(archived=True)
    plan = prepare_plan(before, before, set(), SystemCatalogue(()))
    assert {item.definition.key for item in plan.changes} == {
        "ServiceItem",
        "Order",
        "Project",
    }
    assert (
        next(item for item in plan.candidates if item.key == "Order")
        .field("serviceItems")
        .archived
    )


def test_generic_humanized_defaults_preserve_custom_translations() -> None:
    assert inverse_names("serviceItem") == ("serviceItems", "Service Items")
    assert inverse_names("contact") == ("contacts", "Contacts")
    assert inverse_names("HTTPServiceItem") == (
        "httpServiceItems",
        "HTTP Service Items",
    )
    labels = {"Order": {"httpServiceItems": "HTTP Service Items"}}
    before: dict[str, object] = {
        "ru": {
            "common": {},
            "entities": {
                "Order": {
                    "singular": "Заказ",
                    "fields": {"httpServiceItems": "Мои позиции"},
                }
            },
        }
    }
    after = with_inverse_labels(before, labels)
    assert after["ru"] == before["ru"]
    assert "en" in after
    assert with_inverse_labels(after, labels) == after


def test_reapplying_legacy_source_preserves_published_endpoint_names_and_settings() -> (
    None
):
    legacy = documents()
    applied = with_polymorphic_inverses(legacy)
    source = json.loads(applied[0].snapshot)
    source["relations"]["context"]["targetEndpoints"]["Order"]["key"] = "customServices"
    target = json.loads(applied[1].snapshot)
    target["fields"]["serviceItems"]["presentation"] = {"detail": False}
    applied = (parse_definition(source), parse_definition(target), applied[2])
    plan = prepare_plan(applied, legacy, set(), SystemCatalogue(()))
    assert all(
        change.before.snapshot == change.definition.snapshot for change in plan.changes
    )
    assert {
        (item.key, field.key): field.id
        for item in plan.candidates
        for field in item.fields
    } == {(item.key, field.key): field.id for item in applied for field in item.fields}


def test_reapplying_only_target_keeps_its_generated_incoming_field() -> None:
    legacy = documents()
    applied = with_polymorphic_inverses(legacy)
    plan = prepare_plan(applied, (legacy[1],), set(), SystemCatalogue(()))
    assert all(
        change.before.snapshot == change.definition.snapshot for change in plan.changes
    )


def test_managed_task_contexts_include_new_crm_types_but_not_task_catalogues() -> None:
    task = document("Task", contexts={"type": "relation_many"})
    task["relations"] = {
        "contexts": {
            "kind": "polymorphic_to_many",
            "sourceField": "contexts",
            "taskContexts": True,
        }
    }
    before = tuple(
        parse_definition(raw)
        for raw in (
            task,
            document("Contact"),
            document("TaskList"),
            document("HTTPService"),
        )
    )
    upgraded = with_polymorphic_inverses(before)
    relation = RelationGraph(upgraded).get("Task", "contexts")
    assert relation.spec.inverse_field("Contact") == "tasks"
    assert relation.spec.inverse_field("HTTPService") == "tasks"
    assert relation.spec.inverse_field("TaskList") is None
    assert inverse_field_labels(upgraded, before)["HTTPService"] == {"tasks": "Tasks"}
