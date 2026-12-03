"""Deferred pure/DDL contracts for relation graphs and row-scope decisions."""

from __future__ import annotations

from dataclasses import replace
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest
from sqlalchemy.dialects import postgresql
from sqlalchemy.schema import CreateTable

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.models import Permission
from mp_crm.core.access.validation import validate_rule
from mp_crm.orm.relations.tables import relation_table, relation_table_name
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError, ValueValidationError
from mp_crm.records.filters import parse_filters
from mp_crm.records.schema_change import plan_changes
from mp_crm.relations.graph import RelationGraph
from tests.workspace_access_support import crm_policy

if TYPE_CHECKING:
    from mp_crm.records.models import ObjectDefinition


MAX_IDENTIFIER_LENGTH = 63


def _mapping(value: object) -> dict[str, object]:
    assert isinstance(value, dict)
    return cast("dict[str, object]", value)


def _target(key: str = "Target") -> dict[str, object]:
    return {
        "formatVersion": 2,
        "key": key,
        "titleField": "name",
        "fields": {"name": {"type": "short_text"}},
    }


def _source(kind: str = "many_to_one") -> dict[str, object]:
    relation: dict[str, object] = {"kind": kind, "sourceField": "target"}
    if kind in {"polymorphic_to_one", "polymorphic_to_many"}:
        relation["allowedTargets"] = ["Target", "Other"]
    else:
        relation["target"] = "Target"
    return {
        "formatVersion": 2,
        "key": "Source",
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text"},
            "target": {
                "type": "relation_many"
                if kind in {"one_to_many", "many_to_many", "polymorphic_to_many"}
                else "relation"
            },
        },
        "relations": {"target": relation},
    }


@pytest.mark.parametrize(
    "kind",
    [
        "one_to_one",
        "one_to_many",
        "many_to_one",
        "many_to_many",
        "polymorphic_to_one",
        "polymorphic_to_many",
    ],
)
def test_relation_kinds_have_typed_fks_and_expected_cardinality(kind: str) -> None:
    graph = RelationGraph(
        [
            parse_definition(_source(kind)),
            parse_definition(_target()),
            parse_definition(_target("Other")),
        ]
    )
    definition = graph.get("Source", "target")
    table = relation_table(definition)
    ddl = str(CreateTable(table).compile(dialect=postgresql.dialect()))
    assert 'REFERENCES "record_Source" (record_id)' in ddl
    if kind in {"polymorphic_to_one", "polymorphic_to_many"}:
        assert (
            "FOREIGN KEY(target_object_id, target_id) REFERENCES record"
            "_identity (object_id, id)"
        ) in ddl
        assert "CHECK (target_object_id IN" in ddl
    else:
        assert 'REFERENCES "record_Target" (record_id)' in ddl
    assert ("UNIQUE (source_id)" in ddl) == (
        kind not in {"one_to_many", "many_to_many", "polymorphic_to_many"}
    )
    assert ("UNIQUE (target_id)" in ddl) == (kind in {"one_to_one", "one_to_many"})


def test_relation_identity_is_stable_for_the_applied_object() -> None:
    source = parse_definition(_source())
    target = parse_definition(_target())
    first = RelationGraph([source, target]).get("Source", "target")
    second = RelationGraph([replace(source), target]).get("Source", "target")
    assert first.id == second.id
    assert relation_table_name(first) == relation_table_name(second)
    assert len(relation_table_name(first).encode()) <= MAX_IDENTIFIER_LENGTH


def test_unknown_target_and_orphan_field_are_rejected() -> None:
    source = parse_definition(_source())
    with pytest.raises(DefinitionError):
        RelationGraph([source])
    raw = _source()
    raw["relations"] = {}
    with pytest.raises(DefinitionError):
        RelationGraph([parse_definition(raw), parse_definition(_target())])


def test_endpoint_types_and_duplicate_endpoint_ownership_are_rejected() -> None:
    raw = _source()
    _mapping(_mapping(raw["fields"])["target"])["type"] = "relation_many"
    with pytest.raises(DefinitionError):
        RelationGraph([parse_definition(raw), parse_definition(_target())])
    raw = _source()
    _mapping(raw["relations"])["second"] = dict(
        _mapping(_mapping(raw["relations"])["target"])
    )
    with pytest.raises(DefinitionError):
        RelationGraph([parse_definition(raw), parse_definition(_target())])


def test_polymorphic_allowlist_is_explicit_and_no_static_target_is_accepted() -> None:
    raw = _source("polymorphic_to_one")
    _mapping(_mapping(raw["relations"])["target"])["allowedTargets"] = []
    with pytest.raises(DefinitionError):
        parse_definition(raw)
    _mapping(_mapping(raw["relations"])["target"])["allowedTargets"] = [
        "Target",
        "Target",
    ]
    with pytest.raises(DefinitionError):
        parse_definition(raw)
    raw = _source("polymorphic_to_one")
    _mapping(_mapping(raw["relations"])["target"])["target"] = "Target"
    with pytest.raises(DefinitionError):
        parse_definition(raw)


def test_required_relations_are_supported_but_defaults_are_rejected() -> None:
    raw = _source()
    _mapping(_mapping(raw["fields"])["target"])["required"] = True
    definition = parse_definition(raw)
    assert definition.field("target").required is True

    raw = _source()
    _mapping(_mapping(raw["fields"])["target"])["defaultValue"] = None
    with pytest.raises(DefinitionError):
        parse_definition(raw)


def test_relation_values_cannot_be_used_as_scalar_filters() -> None:
    definition = parse_definition(_source())
    for condition in (
        {"field": "target", "op": "eq", "value": "x"},
        {"field": "target", "op": "in", "value": ["x"]},
    ):
        with pytest.raises(ValueValidationError):
            parse_filters([condition], definition)


def test_add_relation_is_additive_but_changing_kind_is_not() -> None:
    old = parse_definition(_target("Source"))
    candidate = parse_definition(_source())
    planned = plan_changes(old, candidate)
    assert planned.definition.id == old.id
    assert planned.definition.field("name").id == old.field("name").id
    raw = _source("one_to_one")
    with pytest.raises(DefinitionError):
        plan_changes(planned.definition, parse_definition(raw))


def _owned() -> tuple[ObjectDefinition, RelationGraph]:
    raw = _source()
    _mapping(_mapping(raw["relations"])["target"])["target"] = "User"
    raw["access"] = {"ownerField": "target"}
    definition = parse_definition(raw)
    graph = RelationGraph([definition, parse_definition(_target("User"))])
    return definition, graph


def test_owner_mapping_requires_user_target_not_arbitrary_scalar() -> None:
    raw = _source()
    raw["access"] = {"ownerField": "target"}
    with pytest.raises(DefinitionError):
        RelationGraph([parse_definition(raw), parse_definition(_target())])
    raw["access"] = {"ownerField": "name"}
    with pytest.raises(DefinitionError):
        parse_definition(raw)


def test_own_scope_builds_a_relation_based_visibility_predicate() -> None:
    definition, graph = _owned()
    actor = uuid4()
    permission = Permission("Source", "read", "own")
    validate_rule(permission, definition)
    decision = RecordDecision(
        definition, crm_policy(1, (permission,)), actor_id=actor, graph=graph
    )
    visibility = decision.visibility("read")
    assert not visibility.unrestricted
    assert visibility.alternatives[0].target_ids == (actor,)
    assert visibility.alternatives[0].relation.spec.source_field == "target"


def test_maximum_granted_scope_wins() -> None:
    definition, graph = _owned()
    rules = tuple(
        Permission("Source", "read", scope) for scope in ("own", "all", "denied")
    )
    decision = RecordDecision(
        definition, crm_policy(1, rules), actor_id=uuid4(), graph=graph
    )
    assert decision.allows("read")
    assert decision.visibility("read").unrestricted
    assert not decision.visibility("read").alternatives
