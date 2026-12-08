"""Trusted declarations protect authoring and repair without touching record access."""

from __future__ import annotations

from copy import deepcopy
from typing import cast

import pytest

from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError
from mp_crm.records.field_catalogue import readable_field
from mp_crm.records.metadata_protection import (
    repair_metadata,
    validate_generated_fields,
)
from mp_crm.records.system_catalogue import SystemCatalogue


def _object(key: str, **fields: object) -> dict[str, object]:
    return {
        "formatVersion": 2,
        "key": key,
        "titleField": "name",
        "fields": {"name": {"type": "short_text"}, **fields},
    }


def _bundle(*items: dict[str, object]) -> dict[str, object]:
    return {"entities": list(items), "translations": {"ru": {"common": {"ui.x": "A"}}}}


def _fields(document: dict[str, object]) -> dict[str, dict[str, object]]:
    return cast("dict[str, dict[str, object]]", document["fields"])


def test_file_repair_uses_trusted_policies_and_preserves_editable_values() -> None:
    base = _object(
        "Product",
        count={"type": "integer"},
        code={
            "type": "short_text",
            "metadataProtection": {
                "editor": False,
                "visible": True,
                "allowedPaths": [],
            },
        },
    )
    installed = deepcopy(base)
    _fields(installed)["note"] = {"type": "short_text"}
    proposed = deepcopy(installed)
    fields = _fields(proposed)
    fields["note"].update(type="decimal", required=True, metadataProtection={})
    fields["code"].update(
        showInFeed=True, metadataProtection={"allowedPaths": ["showInFeed"]}
    )
    fields["count"].update(type="boolean", presentation={"detail": False})
    del fields["name"]
    proposed["relations"] = {}
    raw = _bundle(proposed)
    fixed = repair_metadata(raw, _bundle(base), _bundle(installed))
    repaired = _fields(cast("list[dict[str, object]]", fixed["entities"])[0])
    assert repaired["name"] == _fields(base)["name"]
    assert repaired["code"] == _fields(base)["code"]
    assert repaired["count"] == {"type": "integer", "presentation": {"detail": False}}
    assert repaired["note"] == {"type": "short_text", "required": True}
    assert fixed["translations"] == raw["translations"]
    assert repair_metadata(fixed, _bundle(base), _bundle(installed)) == fixed
    assert fields["count"]["type"] == "boolean"


def test_api_resolves_actual_tag_and_task_inverse_fields_on_custom_objects() -> None:
    owner = _object("Task", contexts={"type": "relation_many"})
    owner["relations"] = {
        "contexts": {
            "kind": "polymorphic_to_many",
            "sourceField": "contexts",
            "taskContexts": True,
            "targetEndpoints": {"Invoice": {"key": "tasks2", "field": "tasks2"}},
        }
    }
    invoice = _object(
        "Invoice", tasks2={"type": "relation_many"}, crmTags2={"type": "relation_many"}
    )
    invoice["relations"] = {
        "crmTags2": {"kind": "many_to_many", "target": "Tag", "sourceField": "crmTags2"}
    }
    installed = [parse_definition(owner), parse_definition(invoice)]
    policies = SystemCatalogue().field_settings_policy(installed)
    assert set(policies["Invoice"]) == {"tasks2", "crmTags2"}
    _fields(invoice)["tasks2"]["showInFeed"] = True
    validate_generated_fields(installed, [installed[0], parse_definition(invoice)])
    _fields(invoice)["tasks2"]["hidden"] = True
    with pytest.raises(DefinitionError, match=r"Invoice\.tasks2.*hidden"):
        validate_generated_fields(installed, [installed[0], parse_definition(invoice)])


def test_factory_declaration_is_immutable_and_enforced_in_schema_validation() -> None:
    original = _object(
        "Product",
        code={
            "type": "short_text",
            "metadataProtection": {
                "visible": True,
                "editor": False,
                "allowedPaths": [],
            },
        },
    )
    definition = parse_definition(original)
    catalogue = SystemCatalogue([definition])
    policy = catalogue.field_settings_policy([definition])["Product"]["code"]
    assert policy["visible"] is True
    assert policy["editor"] is False
    _fields(original)["code"]["showInFeed"] = True
    with pytest.raises(DefinitionError, match="showInFeed"):
        catalogue.validate(parse_definition(original), current=definition)
    _fields(original)["code"]["metadataProtection"] = {"editor": True}
    with pytest.raises(DefinitionError, match="factory-owned"):
        catalogue.validate(parse_definition(original), current=definition)


def test_checkpoint_preserves_independent_lifecycle_permissions() -> None:
    raw = _object(
        "Product",
        retiredCode={
            "type": "short_text",
            "metadataProtection": {
                "visible": True,
                "editor": False,
                "archive": True,
                "delete": False,
                "override": False,
            },
        },
    )
    definition = parse_definition(raw)
    catalogue = SystemCatalogue([definition])
    catalogue.require_lifecycle(
        [definition], "Product", "field", "retiredCode", operation="archive"
    )
    with pytest.raises(DefinitionError, match="managed"):
        catalogue.require_lifecycle(
            [definition], "Product", "field", "retiredCode", operation="hard"
        )
    proposed = deepcopy(raw)
    field = _fields(proposed)["retiredCode"]
    field.update(archived=True, showInFeed=True)
    del field["metadataProtection"]
    fixed = repair_metadata(_bundle(proposed), _bundle(), _bundle(raw))
    result = _fields(cast("list[dict[str, object]]", fixed["entities"])[0])[
        "retiredCode"
    ]
    assert result == {**_fields(raw)["retiredCode"], "archived": True}


def test_declared_object_and_relation_repair_and_lifecycle() -> None:
    raw = _object("Product", contact={"type": "relation"})
    raw["metadataProtection"] = {
        "visible": False,
        "editor": False,
        "allowedPaths": ["feedEnabled"],
        "archive": True,
    }
    relation = {
        "kind": "one_to_one",
        "sourceField": "contact",
        "target": "Contact",
        "metadataProtection": {
            "visible": True,
            "editor": False,
            "delete": True,
            "override": False,
        },
    }
    raw["relations"] = {"contact": relation}
    definition = parse_definition(raw)
    catalogue = SystemCatalogue([definition])
    assert catalogue.object_settings_policy()["Product"]["visible"] is False
    assert (
        catalogue.relation_settings_policy([definition])["Product"]["contact"]["editor"]
        is False
    )
    catalogue.require_lifecycle(
        [definition], "Product", "object", "Product", operation="archive"
    )
    catalogue.require_lifecycle(
        [definition], "Product", "relation", "contact", operation="hard"
    )
    with pytest.raises(DefinitionError):
        catalogue.require_lifecycle(
            [definition], "Product", "relation", "contact", operation="archive"
        )
    with pytest.raises(DefinitionError):
        catalogue.require_lifecycle(
            [definition], "Product", "object", "Product", operation="hard"
        )
    candidate = {
        **raw,
        "feedEnabled": True,
        "titleField": "contact",
        "metadataProtection": {"delete": True},
        "relations": {
            "contact": {**relation, "target": "Customer", "metadataProtection": {}}
        },
    }
    expected = _bundle({**raw, "feedEnabled": True})
    for factory in (_bundle(raw), _bundle()):
        assert repair_metadata(_bundle(candidate), factory, _bundle(raw)) == expected
        assert repair_metadata(expected, factory, _bundle(raw)) == expected
    with pytest.raises(DefinitionError, match="factory-owned"):
        catalogue.validate(
            parse_definition({**raw, "metadataProtection": {"delete": True}}),
            current=definition,
        )
    assert repair_metadata(
        _bundle({**raw, "relations": {}}), _bundle(raw), _bundle(raw)
    ) == _bundle({**raw, "relations": {}})


def test_relation_overrides_only_accept_declared_target_list() -> None:
    raw = _object("Product", related={"type": "relation"})
    relation = {
        "kind": "polymorphic_to_one",
        "sourceField": "related",
        "allowedTargets": ["Contact"],
        "metadataProtection": {"editor": True, "allowedPaths": ["allowedTargets"]},
    }
    raw["relations"] = {"related": relation}
    installed = parse_definition(raw)
    catalogue = SystemCatalogue([installed])
    assert catalogue.relation_settings_policy([installed])["Product"]["related"][
        "allowedPaths"
    ] == ["allowedTargets"]
    allowed = {
        **raw,
        "relations": {"related": {**relation, "allowedTargets": ["Group"]}},
    }
    catalogue.validate(parse_definition(allowed), current=installed)
    assert repair_metadata(_bundle(allowed), _bundle(raw), _bundle(raw)) == _bundle(
        allowed
    )
    candidate = {
        **raw,
        "relations": {
            "related": {**relation, "allowedTargets": ["Group"], "sourceField": "other"}
        },
    }
    assert repair_metadata(_bundle(candidate), _bundle(raw), _bundle(raw)) == _bundle(
        allowed
    )


def test_record_uuid_uses_the_protected_envelope() -> None:
    original = _object("Product")
    definition = parse_definition(original)
    field = readable_field(definition, "recordId")
    assert field.storage == "envelope"
    assert field.api_read
    assert not field.api_write
    assert not field.inline_editable
    assert field.query_filter
    assert field.presentation_create
    assert not any(item.key == field.key for item in definition.fields)

    catalogue = SystemCatalogue()
    policy = catalogue.field_settings_policy([definition])["*"][field.key]
    assert policy["visible"] is True
    assert policy["archive"] is False
    assert policy["delete"] is False
    assert "type" not in cast("list[str]", policy["allowedPaths"])
    with pytest.raises(DefinitionError, match="managed by the application"):
        catalogue.require_lifecycle([definition], "Product", "field", field.key)

    _fields(original)[field.key] = {"type": "integer", "storage": "envelope"}
    with pytest.raises(DefinitionError, match="managed by the application"):
        parse_definition(original)
