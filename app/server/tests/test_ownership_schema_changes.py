"""Ownership and inverse endpoint evolution retain their existing identities."""

from __future__ import annotations

from copy import deepcopy
from typing import cast

import pytest

from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError
from mp_crm.records.schema_change import plan_changes
from mp_crm.relations.graph import RelationGraph


def _source(access: dict[str, str]) -> dict[str, object]:
    return {
        "formatVersion": 2,
        "key": "OwnedExample",
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text"},
            "assignee": {"type": "relation"},
            "otherAssignee": {"type": "relation"},
            "team": {"type": "relation"},
            "otherTeam": {"type": "relation"},
        },
        "relations": {
            field: {"kind": "many_to_one", "sourceField": field, "target": target}
            for field, target in (
                ("assignee", "User"),
                ("otherAssignee", "User"),
                ("team", "Group"),
                ("otherTeam", "Group"),
            )
        },
        "access": access,
    }


def _relations(source: dict[str, object]) -> dict[str, dict[str, object]]:
    return cast("dict[str, dict[str, object]]", source["relations"])


def test_owner_can_be_enabled_without_changing_an_applied_group_mapping() -> None:
    before = parse_definition(_source({"groupField": "team"}))
    after = parse_definition(_source({"ownerField": "assignee", "groupField": "team"}))
    change = plan_changes(before, after)
    assert change.definition.id == before.id
    assert change.definition.owner_field == "assignee"
    assert change.definition.group_field == "team"
    assert change.definition.relations == before.relations
    assert change.definition.field("assignee").id == before.field("assignee").id
    assert not change.additions
    assert not change.deletions


@pytest.mark.parametrize("group", [False, True])
def test_owner_disable_retains_fields_relations_and_group_mapping(
    *, group: bool
) -> None:
    retained = {"groupField": "team"} if group else {}
    before = parse_definition(_source({"ownerField": "assignee", **retained}))
    change = plan_changes(before, parse_definition(_source(retained)))
    assert change.definition.owner_field is None
    assert change.definition.group_field == before.group_field
    assert change.definition.relations == before.relations
    assert change.definition.fields == before.fields
    assert not change.additions
    assert not change.deletions
    assert not change.updates


@pytest.mark.parametrize(
    ("before_access", "after_access"),
    [
        ({"ownerField": "assignee"}, {"ownerField": "otherAssignee"}),
        ({"groupField": "team"}, {}),
        ({"groupField": "team"}, {"groupField": "otherTeam"}),
        (
            {"ownerField": "assignee"},
            {"ownerField": "assignee", "groupField": "team"},
        ),
    ],
)
def test_remapping_owner_and_existing_group_transition_rules_remain_protected(
    before_access: dict[str, str], after_access: dict[str, str]
) -> None:
    with pytest.raises(DefinitionError, match="ownership mapping"):
        plan_changes(
            parse_definition(_source(before_access)),
            parse_definition(_source(after_access)),
        )


@pytest.mark.parametrize(
    "kind", ["one_to_one", "one_to_many", "many_to_one", "many_to_many"]
)
def test_static_relation_can_gain_its_missing_inverse_endpoint(kind: str) -> None:
    source = _source({})
    source["fields"] = {
        "name": {"type": "short_text"},
        "target": {
            "type": "relation_many"
            if kind in {"one_to_many", "many_to_many"}
            else "relation"
        },
    }
    source["relations"] = {
        "canonical": {"kind": kind, "sourceField": "target", "target": "Target"}
    }
    target: dict[str, object] = {
        "formatVersion": 2,
        "key": "Target",
        "titleField": "name",
        "fields": {"name": {"type": "short_text"}},
    }
    old_source, old_target = parse_definition(source), parse_definition(target)
    old_relation = RelationGraph([old_source, old_target]).get(
        "OwnedExample", "canonical"
    )
    _relations(source)["canonical"].update(
        {"targetField": "sources", "targetKey": "relatedSources"}
    )
    cast("dict[str, object]", target["fields"])["sources"] = {
        "type": "relation_many"
        if kind in {"many_to_one", "many_to_many"}
        else "relation"
    }
    next_source = plan_changes(old_source, parse_definition(source)).definition
    next_target = plan_changes(old_target, parse_definition(target)).definition
    relation = RelationGraph([next_source, next_target]).get(
        "OwnedExample", "canonical"
    )
    assert relation.id == old_relation.id
    assert relation.spec.target_field == "sources"
    assert relation.spec.target_key == "relatedSources"
    assert next_source.id == old_source.id
    assert next_source.field("target").id == old_source.field("target").id
    assert next_target.id == old_target.id


@pytest.mark.parametrize("existing", [None, "incoming"])
def test_missing_or_unchanged_inverse_key_preserves_the_physical_relation_shape(
    existing: str | None,
) -> None:
    source = _source({})
    if existing is not None:
        _relations(source)["assignee"]["targetKey"] = existing
    before = parse_definition(source)
    _relations(source)["assignee"]["targetKey"] = "incoming"
    changed = plan_changes(before, parse_definition(source))
    assert changed.definition.id == before.id
    assert changed.definition.relations[0].target_key == "incoming"


@pytest.mark.parametrize(
    "edit",
    [
        {"targetField": None},
        {"targetField": "renamed"},
        {"target": "Other"},
        {"sourceField": "otherAssignee"},
        {"kind": "one_to_one"},
    ],
)
def test_existing_inverse_and_relation_topology_cannot_be_replaced(
    edit: dict[str, object],
) -> None:
    source = _source({})
    _relations(source)["assignee"]["targetField"] = "incoming"
    before = parse_definition(source)
    changed = deepcopy(source)
    _relations(changed)["assignee"].update(edit)
    with pytest.raises(DefinitionError, match="applied relation"):
        plan_changes(before, parse_definition(changed))
