"""Archive/restore keeps relation identity and storage while hiding endpoints."""

from __future__ import annotations

from typing import cast

import pytest

from mp_crm.orm.relations.tables import relation_table_name
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError, ValueValidationError
from mp_crm.records.schema_change import plan_changes
from mp_crm.relations.graph import RelationGraph


def _mapping(value: object) -> dict[str, object]:
    assert isinstance(value, dict)
    return cast("dict[str, object]", value)


def _target() -> dict[str, object]:
    return {
        "formatVersion": 2,
        "key": "Target",
        "titleField": "name",
        "fields": {"name": {"type": "short_text"}},
    }


def _source(*, archived: bool = False) -> dict[str, object]:
    return {
        "formatVersion": 2,
        "key": "Source",
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text"},
            "target": {"type": "relation", "archived": archived},
        },
        "relations": {
            "target": {
                "kind": "many_to_one",
                "sourceField": "target",
                "target": "Target",
                "archived": archived,
            }
        },
    }


def test_archived_relation_is_declared_but_hidden_from_runtime_graph() -> None:
    source = parse_definition(_source(archived=True))
    graph = RelationGraph([source, parse_definition(_target())])

    assert len(graph.declared()) == 1
    assert graph.declared()[0].spec.archived
    assert graph.all() == ()
    with pytest.raises(ValueValidationError):
        graph.get("Source", "target")
    with pytest.raises(DefinitionError):
        graph.endpoint("Source", "target")


def test_relation_and_endpoint_archive_state_must_match() -> None:
    raw = _source(archived=True)
    _mapping(_mapping(raw["fields"])["target"])["archived"] = False

    source = parse_definition(raw)
    with pytest.raises(DefinitionError):
        RelationGraph([source, parse_definition(_target())])


def test_relation_archive_restore_preserves_identity_and_table_name() -> None:
    target = parse_definition(_target())
    active = parse_definition(_source())
    archived_candidate = parse_definition(_source(archived=True))

    archived_change = plan_changes(active, archived_candidate)
    archived = archived_change.definition
    active_relation = RelationGraph([active, target]).declared()[0]
    archived_relation = RelationGraph([archived, target]).declared()[0]

    assert archived_relation.id == active_relation.id
    assert relation_table_name(archived_relation) == relation_table_name(
        active_relation
    )
    assert archived.field("target").archived
    assert archived_relation.spec.archived

    restored_change = plan_changes(archived, parse_definition(_source()))
    restored = restored_change.definition
    restored_relation = RelationGraph([restored, target]).declared()[0]

    assert restored_relation.id == active_relation.id
    assert relation_table_name(restored_relation) == relation_table_name(
        active_relation
    )
    assert not restored.field("target").archived
    assert not restored_relation.spec.archived
