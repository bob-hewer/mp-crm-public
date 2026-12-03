"""One relation lifecycle applies to every native inverse endpoint."""

from __future__ import annotations

from typing import Literal, cast

import pytest

from mp_crm.core.configuration.bundle import ConfigurationBundle
from mp_crm.core.configuration.errors import ConfigurationInvalidError
from mp_crm.core.configuration.lifecycle import LifecycleCommand, lifecycle_bundle
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError
from mp_crm.records.schema_change import plan_changes
from mp_crm.relations.graph import RelationGraph
from tests.test_polymorphic_inverse_metadata import documents, relation


def bundle(raw: list[dict[str, object]]) -> ConfigurationBundle:
    return ConfigurationBundle.parse(
        {
            "formatVersion": 3,
            "entities": raw,
            "layouts": [],
            "navigation": None,
            "translations": {},
            "catalogs": [],
            "pipelines": [],
        },
        installed=True,
    )


@pytest.mark.parametrize("operation", ["archive", "soft", "hard"])
def test_inverse_field_lifecycle_updates_all_endpoints(
    operation: Literal["archive", "soft", "hard"],
) -> None:
    current = bundle(documents())
    command = LifecycleCommand(
        "PolyAccount",
        "field",
        "sources",
        operation,
        current.digest,
        confirmation="sources",
    )
    changed = lifecycle_bundle(current, command)
    definitions = {item.key: item for item in changed.definitions}
    for key, field in (
        ("PolySource", "parents"),
        ("PolyAccount", "sources"),
        ("PolyContact", "relatedSources"),
    ):
        if operation == "hard":
            assert field not in {item.key for item in definitions[key].fields}
        else:
            assert definitions[key].field(field).archived
    if operation == "hard":
        assert definitions["PolySource"].relations == ()
    else:
        assert definitions["PolySource"].relations[0].archived


def test_inverse_restore_keeps_per_target_keys_and_fields() -> None:
    current = bundle(documents())
    archived = lifecycle_bundle(
        current,
        LifecycleCommand(
            "PolySource", "relation", "parents", "archive", current.digest
        ),
    )
    restored = lifecycle_bundle(
        archived,
        LifecycleCommand(
            "PolyContact", "field", "relatedSources", "restore", archived.digest
        ),
    )
    restored_source = next(
        item for item in restored.definitions if item.key == "PolySource"
    )
    current_source = next(
        item for item in current.definitions if item.key == "PolySource"
    )
    assert (
        restored_source.relations[0].target_endpoints
        == current_source.relations[0].target_endpoints
    )
    assert all(
        not field.archived
        for definition in restored.definitions
        for field in definition.fields
    )


@pytest.mark.parametrize("target", ["Group", "Role", "ManagedTarget"])
def test_certified_optional_inverse_lifecycle_can_touch_protected_target(
    target: str,
) -> None:
    raw = documents()
    relation(raw[0])["allowedTargets"] = [target, "PolyContact"]
    endpoints = cast("dict[str, object]", relation(raw[0])["targetEndpoints"])
    endpoints[target] = endpoints.pop("PolyAccount")
    raw[1]["key"] = target
    if target == "ManagedTarget":
        raw[1]["serviceManaged"] = True
    else:
        raw[1]["persistence"] = "system"
    current = bundle(raw)
    changed = lifecycle_bundle(
        current, LifecycleCommand(target, "field", "sources", "archive", current.digest)
    )
    assert (
        next(item for item in changed.definitions if item.key == target)
        .field("sources")
        .archived
    )
    with pytest.raises(ConfigurationInvalidError):
        lifecycle_bundle(
            current,
            LifecycleCommand(target, "field", "name", "archive", current.digest),
        )


def test_inverse_field_command_cannot_delete_managed_source_relation() -> None:
    raw = documents()
    raw[0]["serviceManaged"] = True
    current = bundle(raw)
    with pytest.raises(ConfigurationInvalidError, match="managed"):
        lifecycle_bundle(
            current,
            LifecycleCommand(
                "PolyAccount",
                "field",
                "sources",
                "hard",
                current.digest,
                confirmation="sources",
            ),
        )


def test_archived_inverse_backfill_requires_explicit_relation_field_allowance() -> None:
    raw: dict[str, object] = {
        "formatVersion": 2,
        "key": "Target",
        "titleField": "name",
        "fields": {"name": {"type": "short_text"}},
    }
    before = parse_definition(raw)
    fields = cast("dict[str, object]", raw["fields"])
    fields["incoming"] = {"type": "relation_many", "archived": True}
    candidate = parse_definition(raw)
    with pytest.raises(DefinitionError, match="new field must be active"):
        plan_changes(before, candidate)
    changed = plan_changes(
        before, candidate, archived_relation_fields=frozenset({"incoming"})
    )
    assert changed.definition.field("incoming").archived
    fields["incoming"] = {"type": "short_text", "archived": True}
    with pytest.raises(DefinitionError, match="new field must be active"):
        plan_changes(
            before,
            parse_definition(raw),
            archived_relation_fields=frozenset({"incoming"}),
        )


def test_object_hard_delete_prunes_only_its_managed_task_context_endpoint() -> None:
    raw = documents()
    task = raw[0]
    task.update(key="Task", serviceManaged=True)
    task["fields"] = {
        "name": {"type": "short_text"},
        "contexts": {"type": "relation_many"},
    }
    task["relations"] = {
        "contexts": {
            "kind": "polymorphic_to_many",
            "sourceField": "contexts",
            "taskContexts": True,
            "targetEndpoints": relation(documents()[0])["targetEndpoints"],
        }
    }
    current = bundle(raw)
    changed = lifecycle_bundle(
        current,
        LifecycleCommand(
            "PolyAccount",
            "object",
            "PolyAccount",
            "hard",
            current.digest,
            confirmation="PolyAccount",
        ),
    )
    before = RelationGraph(current.definitions).get("Task", "contexts")
    after = RelationGraph(changed.definitions).get("Task", "contexts")
    assert [item.object_key for item in after.spec.target_endpoints] == ["PolyContact"]
    assert after.spec.inverse_key("PolyContact") == before.spec.inverse_key(
        "PolyContact"
    )
    with pytest.raises(DefinitionError, match="immutable"):
        plan_changes(before.source, after.source)
    change = plan_changes(
        before.source,
        after.source,
        removed_relation_targets=frozenset({"PolyAccount"}),
    )
    assert change.definition.id == before.source.id
    assert change.definition.field("contexts") == before.source.field("contexts")


def test_object_removal_allowance_never_removes_an_ordinary_relation_endpoint() -> None:
    raw = documents()
    before = parse_definition(raw[0])
    cast("dict[str, object]", relation(raw[0])["targetEndpoints"]).pop("PolyAccount")
    with pytest.raises(DefinitionError, match="immutable"):
        plan_changes(
            before,
            parse_definition(raw[0]),
            removed_relation_targets=frozenset({"PolyAccount"}),
        )
