"""Factory ownership is merged by property, never by blanket source replacement."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, cast

import pytest

from mp_crm.orm.factory_schema import factory_digest
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError
from mp_crm.records.factory_reconciliation import reconcile_factory
from mp_crm.records.system_catalogue import SystemCatalogue

if TYPE_CHECKING:
    from mp_crm.records.models import ObjectDefinition


def definition(**fields: object) -> ObjectDefinition:
    return parse_definition(
        {
            "formatVersion": 2,
            "key": "User",
            "titleField": "name",
            "persistence": "system",
            "fields": {"name": {"type": "short_text"}, **fields},
        }
    )


def document(item: ObjectDefinition) -> dict[str, object]:
    return cast("dict[str, object]", json.loads(item.snapshot))


def test_factory_property_merge_preserves_user_changes_and_custom_identities() -> None:
    before = definition(
        score={"type": "integer", "defaultValue": 2, "config": {"min": 0, "max": 10}}
    )
    installed = document(before)
    fields = cast("dict[str, dict[str, object]]", installed["fields"])
    fields["score"]["hidden"] = True
    fields["custom"] = {"type": "short_text"}
    current = parse_definition(installed)
    target = document(before)
    cast("dict[str, dict[str, object]]", target["fields"])["score"]["defaultValue"] = 7
    result = reconcile_factory([parse_definition(target)], [current], [before])
    updated = result.definitions[0]
    assert (
        updated.field("score").default
        == cast("dict[str, dict[str, object]]", target["fields"])["score"][
            "defaultValue"
        ]
    )
    assert updated.field("score").hidden is True
    assert updated.field("score").id == current.field("score").id
    assert updated.field("custom").id == current.field("custom").id
    assert "custom" not in {item.key for item in result.protected[0].fields}


def test_conflicting_factory_property_changes_fail_closed() -> None:
    before = definition(score={"type": "integer", "defaultValue": 2})
    current = definition(score={"type": "integer", "defaultValue": 3})
    target = definition(score={"type": "integer", "defaultValue": 4})
    with pytest.raises(DefinitionError, match="conflicts"):
        reconcile_factory([target], [current], [before])


def test_factory_retirement_and_reintroduction_preserve_field_identity() -> None:
    before = definition(
        retired={"type": "integer", "required": True, "defaultValue": 2}
    )
    current = parse_definition(document(before))
    target = definition()
    retired = reconcile_factory([target], [current], [before])
    archived = retired.definitions[0]
    assert archived.field("retired").archived is True
    assert archived.field("retired").id == current.field("retired").id
    restored = reconcile_factory([before], [archived], [target], retired.protected)
    assert restored.definitions[0].field("retired").archived is False
    assert restored.definitions[0].field("retired").id == current.field("retired").id


@pytest.mark.parametrize(
    "change", ["custom_collision", "type", "missing", "retire_override"]
)
def test_unsafe_factory_transitions_require_explicit_migration(change: str) -> None:
    before = definition(score={"type": "integer"})
    current = parse_definition(document(before))
    target = before
    if change == "custom_collision":
        current = definition(score={"type": "integer"}, custom={"type": "integer"})
        target = definition(score={"type": "integer"}, custom={"type": "integer"})
    elif change == "type":
        target = definition(score={"type": "short_text"})
    elif change == "missing":
        current = definition()
    else:
        current = definition(score={"type": "integer", "hidden": True})
        target = definition()
    with pytest.raises(DefinitionError):
        reconcile_factory([target], [current], [before])


def test_retired_system_fields_are_immutable_during_normal_publication() -> None:
    before = definition(score={"type": "integer"})
    target = definition()
    result = reconcile_factory([target], [before], [before])
    archived = result.definitions[0]
    catalogue = SystemCatalogue([target])
    catalogue.validate(archived, current=archived)
    with pytest.raises(DefinitionError):
        catalogue.validate(before, current=archived)
    with pytest.raises(DefinitionError):
        catalogue.validate(target, current=archived)


def test_factory_digest_ignores_applied_ids_and_document_property_order() -> None:
    first = definition(score={"type": "integer"})
    second = parse_definition(document(first))
    assert first.id != second.id
    assert factory_digest([first]) == factory_digest([second])


def test_noncore_factory_entity_retirement_and_restore_are_identity_stable() -> None:
    raw = document(definition(score={"type": "integer"}))
    raw["key"] = "FactoryThing"
    original = parse_definition(raw)
    retired = reconcile_factory([], [original], [original])
    archived = retired.definitions[0]
    assert archived.archived is True
    restored = reconcile_factory([original], [archived], [], retired.protected)
    assert restored.definitions[0].archived is False
    assert restored.definitions[0].id == original.id


def test_group_retirement_extras_are_preserved_but_cannot_be_authored() -> None:
    raw = document(definition())
    raw["key"] = "Group"
    shipped = parse_definition(raw)
    current_doc = document(shipped)
    cast("dict[str, object]", current_doc["fields"])["old"] = {
        "type": "integer",
        "archived": True,
        "editability": "read_only",
    }
    current = parse_definition(current_doc)
    catalogue = SystemCatalogue([shipped])
    catalogue.validate(current, current=current)
    with pytest.raises(DefinitionError):
        catalogue.validate(current, current=shipped)


def test_user_custom_archived_field_can_be_restored_or_removed() -> None:
    shipped = definition()
    current = definition(custom={"type": "integer", "archived": True})
    catalogue = SystemCatalogue([shipped])
    catalogue.validate(definition(custom={"type": "integer"}), current=current)
    catalogue.validate(shipped, current=current)


def test_contact_presentation_can_be_published_without_replacing_identity() -> None:
    raw = document(definition())
    raw.update(key="Contact", persistence="physical", ui={"icon": "address-book"})
    base = parse_definition(raw)
    catalogue = SystemCatalogue([base])
    custom = parse_definition({**raw, "ui": {"icon": "user"}, "feedEnabled": True})
    catalogue.validate(custom, current=base)
    catalogue.validate(base, current=custom)


def test_installed_contact_fields_are_user_owned_across_publications() -> None:
    raw = document(definition())
    raw.update(key="Contact", persistence="physical")
    base = parse_definition(raw)
    fields = dict(cast("dict[str, object]", raw["fields"]))
    fields["name"] = {"type": "short_text", "config": {"maxLength": 120}}
    fields["extra"] = {"type": "integer", "editability": "read_only"}
    edited = parse_definition({**raw, "fields": fields})
    catalogue = SystemCatalogue([base])
    catalogue.validate(edited, current=base)
    assert catalogue.add_missing_fields(edited) == edited
    assert not catalogue.reconcile_factory([edited], [base]).operations
    assert not catalogue.reconcile_factory([], [base]).definitions
    assert "Contact" not in catalogue.protected_keys()
