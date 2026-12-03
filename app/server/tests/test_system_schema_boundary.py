"""User authoring preserves built-ins; Group/Role schemas follow shipped migrations."""

import json
from typing import cast

import pytest

from mp_crm.bootstrap.system_resources import system_catalogue
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError
from mp_crm.records.system_catalogue import SystemCatalogue


@pytest.mark.parametrize("key", ["Group", "Role"])
@pytest.mark.parametrize("operation", ["add", "remove", "type", "index"])
def test_group_and_role_schema_authoring_is_deployment_only(
    key: str, operation: str
) -> None:
    catalogue = system_catalogue()
    base = next(item for item in catalogue.definitions() if item.key == key)
    document = cast("dict[str, object]", json.loads(base.snapshot))
    fields = cast("dict[str, object]", document["fields"])
    if operation == "add":
        fields["custom"] = {"type": "short_text"}
    elif operation == "remove":
        del fields["description"]
    elif operation == "type":
        fields["description"] = {"type": "integer"}
    else:
        cast("list[object]", document["indexes"]).append(
            {"key": "custom", "fields": ["name"]}
        )
    with pytest.raises(DefinitionError):
        catalogue.validate(parse_definition(document))


def test_shipped_group_schema_change_can_add_its_migrated_field() -> None:
    base = next(
        item for item in system_catalogue().definitions() if item.key == "Group"
    )
    document = cast("dict[str, object]", json.loads(base.snapshot))
    cast("dict[str, object]", document["fields"])["architectureField"] = {
        "type": "short_text"
    }
    shipped = parse_definition(document)
    migrated = SystemCatalogue([shipped]).add_missing_fields(base)
    assert migrated.field("architectureField").type == "short_text"


@pytest.mark.parametrize("key", ["User", "Group", "Role"])
def test_equivalent_installed_system_index_order_and_defaults_are_preserved(
    key: str,
) -> None:
    catalogue = system_catalogue()
    base = next(item for item in catalogue.definitions() if item.key == key)
    document = cast("dict[str, object]", json.loads(base.snapshot))
    indexes = cast("list[dict[str, object]]", document["indexes"])
    indexes.reverse()  # Existing local Role has nameUnique before systemKeyUnique.
    for index in indexes:
        index["method"] = "btree"
    installed = parse_definition(document)
    catalogue.validate(installed)
    upgraded = catalogue.add_missing_fields(installed)
    assert upgraded.snapshot == installed.snapshot
    assert catalogue.add_missing_fields(upgraded).snapshot == upgraded.snapshot


@pytest.mark.parametrize("key", ["Group", "Role"])
@pytest.mark.parametrize("change", ["remove", "unique", "fields", "method"])
def test_predefined_system_index_semantic_changes_remain_protected(
    key: str,
    change: str,
) -> None:
    catalogue = system_catalogue()
    base = next(item for item in catalogue.definitions() if item.key == key)
    document = cast("dict[str, object]", json.loads(base.snapshot))
    indexes = cast("list[dict[str, object]]", document["indexes"])
    if change == "remove":
        indexes.pop()
    elif change == "unique":
        indexes[0]["unique"] = False
    elif change == "fields":
        indexes[0]["fields"] = ["description"]
    else:
        indexes[0]["method"] = "gin_trgm"
        indexes[0]["unique"] = False
    with pytest.raises(DefinitionError):
        catalogue.validate(parse_definition(document))
