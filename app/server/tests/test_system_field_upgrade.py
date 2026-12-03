import json

import pytest

from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError
from mp_crm.records.system_catalogue import SystemCatalogue


def test_optional_system_addition_preserves_existing_fields_and_is_idempotent() -> None:
    original = {
        "formatVersion": 2,
        "key": "User",
        "titleField": "displayName",
        "persistence": "system",
        "fields": {"displayName": {"type": "short_text"}},
    }
    base = parse_definition(original)
    shipped = json.loads(base.snapshot)
    shipped["fields"]["recordImage"] = {"type": "image", "config": {"mode": "avatar"}}
    installed = json.loads(base.snapshot)
    installed["fields"]["custom"] = {"type": "short_text"}
    current = parse_definition(installed)
    catalogue = SystemCatalogue([parse_definition(shipped)])
    upgraded = catalogue.add_missing_fields(current)
    assert upgraded.id == current.id
    assert upgraded.field("custom").id == current.field("custom").id
    assert upgraded.field("displayName").id == current.field("displayName").id
    assert upgraded.field("recordImage").type == "image"
    assert catalogue.add_missing_fields(upgraded).snapshot == upgraded.snapshot
    broken = json.loads(upgraded.snapshot)
    broken["fields"]["displayName"]["type"] = "integer"
    with pytest.raises(DefinitionError):
        catalogue.add_missing_fields(parse_definition(broken))


def test_shipped_readonly_tightening_preserves_field_identity() -> None:
    source = {
        "formatVersion": 2,
        "key": "User",
        "titleField": "username",
        "persistence": "system",
        "fields": {"username": {"type": "short_text"}},
    }
    current = parse_definition(source)
    shipped = json.loads(current.snapshot)
    shipped["fields"]["username"]["editability"] = "read_only"
    catalogue = SystemCatalogue([parse_definition(shipped)])
    updated = catalogue.add_missing_fields(current)
    assert updated.field("username").id == current.field("username").id
    assert updated.field("username").editability == "read_only"
    assert catalogue.add_missing_fields(updated).snapshot == updated.snapshot


def test_optional_profile_relaxation_and_unique_index_preserve_extensions() -> None:
    current = parse_definition(
        {
            "formatVersion": 2,
            "key": "User",
            "titleField": "displayName",
            "persistence": "system",
            "fields": {
                "displayName": {"type": "short_text", "required": True},
                "custom": {"type": "short_text"},
            },
        }
    )
    shipped = parse_definition(
        {
            "formatVersion": 2,
            "key": "User",
            "titleField": "displayName",
            "persistence": "system",
            "fields": {
                "displayName": {"type": "short_text"},
                "username": {"type": "short_text"},
            },
            "indexes": [
                {"key": "usernameUnique", "fields": ["username"], "unique": True}
            ],
        }
    )
    catalogue = SystemCatalogue([shipped])
    upgraded = catalogue.add_missing_fields(current)
    assert upgraded.field("displayName").required is False
    assert upgraded.field("displayName").id == current.field("displayName").id
    assert upgraded.field("custom").id == current.field("custom").id
    assert "usernameUnique" in upgraded.snapshot
    assert catalogue.add_missing_fields(upgraded).snapshot == upgraded.snapshot
