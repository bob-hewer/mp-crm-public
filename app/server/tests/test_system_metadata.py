"""Pure contracts for system entities, extension planning and write restrictions."""

from __future__ import annotations

from copy import deepcopy
from datetime import UTC, datetime
from pathlib import Path
from typing import cast
from uuid import uuid4

import pytest
from sqlalchemy.dialects import postgresql
from sqlalchemy.schema import CreateTable

from mp_crm.orm.identity.tables import identity_tables
from mp_crm.records.definitions import parse_definition, read_object_resources
from mp_crm.records.errors import DefinitionError, ValueValidationError
from mp_crm.records.models import RecordResult
from mp_crm.records.schema_change import plan_changes
from mp_crm.records.serialization import record_payload
from mp_crm.records.storage import record_table
from mp_crm.records.system_catalogue import SystemCatalogue
from mp_crm.records.write_access import RecordWriteAccess


def _source() -> dict[str, object]:
    path = (
        Path(__file__).resolve().parents[2]
        / "resources/server/metadata/system/objects/User"
    )
    return read_object_resources(path)


def _fields(document: dict[str, object]) -> dict[str, dict[str, object]]:
    return cast("dict[str, dict[str, object]]", document["fields"])


def test_user_uses_the_common_definition_and_native_table() -> None:
    definition = parse_definition(_source())
    assert definition.persistence == "system"
    assert definition.field("isSystemAdministrator").editability == "read_only"
    assert definition.field("displayName").editability == "editable"
    table = record_table(definition)
    assert table.c.email.type.python_type is str
    assert any(index.unique for index in table.indexes)
    sql = str(CreateTable(table).compile(dialect=postgresql.dialect()))
    assert "record_identity" in sql
    assert "iam_user" not in sql
    _, credentials = identity_tables(table)
    fk = next(iter(credentials.c.user_id.foreign_keys))
    assert fk.column is table.c.record_id
    assert "password_hash" not in table.c


def test_add_field_preserves_generic_object_and_field_identities() -> None:
    source = _source()
    original = parse_definition(source)
    extended = deepcopy(source)
    _fields(extended)["department"] = {"type": "short_text"}
    candidate = parse_definition(extended)
    SystemCatalogue([original]).validate(candidate)
    plan = plan_changes(original, candidate)
    assert plan.definition.id == original.id
    for field in original.fields:
        assert plan.definition.field(field.key).id == field.id
    assert tuple(field.key for field in plan.additions) == ("department",)
    assert plan.definition.field("department").editability == "editable"


@pytest.mark.parametrize("change", ["remove", "type", "editability", "persistence"])
def test_system_core_definition_cannot_be_replaced(change: str) -> None:
    source = _source()
    base = parse_definition(source)
    modified = deepcopy(source)
    if change == "remove":
        del _fields(modified)["isSystemAdministrator"]
    elif change == "type":
        _fields(modified)["isSystemAdministrator"]["type"] = "integer"
    elif change == "editability":
        _fields(modified)["isSystemAdministrator"]["editability"] = "editable"
    else:
        modified["persistence"] = "physical"
    with pytest.raises(DefinitionError):
        SystemCatalogue([base]).validate(parse_definition(modified))


@pytest.mark.parametrize("mutation", ["remove", "required", "type"])
def test_schema_planning_rejects_non_additive_changes(mutation: str) -> None:
    source = _source()
    applied = parse_definition(source)
    candidate = deepcopy(source)
    if mutation == "remove":
        del _fields(candidate)["blockedAt"]
    else:
        field: dict[str, object] = {"type": "short_text"}
        if mutation == "required":
            field["required"] = True
        elif mutation == "type":
            _fields(candidate)["displayName"]["type"] = "integer"
        _fields(candidate)["department"] = field
    with pytest.raises(DefinitionError):
        plan_changes(applied, parse_definition(candidate))


@pytest.mark.parametrize(
    "field",
    ["email", "isSystemAdministrator", "blockedAt", "credentialVersion"],
)
def test_generic_writer_cannot_mutate_account_security_fields(field: str) -> None:
    definition = parse_definition(_source())
    with pytest.raises(ValueValidationError):
        RecordWriteAccess().check(definition, "update", {field: None})


def test_scoped_command_grant_does_not_change_ordinary_writer_policy() -> None:
    definition = parse_definition(_source())
    ordinary = RecordWriteAccess()
    commands = RecordWriteAccess(system_commands=frozenset({"User"}))
    with pytest.raises(ValueValidationError):
        ordinary.check(definition, "create", {"email": "u@example.com"})
    commands.check(definition, "create", {"email": "u@example.com"})
    commands.check(definition, "update", {"blockedAt": None})
    ordinary.check(definition, "update", {"displayName": "New name"})
    with pytest.raises(ValueValidationError):
        ordinary.check(definition, "update", {"blockedAt": None})
    for access in (ordinary, commands):
        with pytest.raises(ValueValidationError):
            access.check(definition, "archive", {})


def test_generic_result_serializes_added_user_fields_without_a_user_class() -> None:
    now = datetime.now(UTC)
    user = RecordResult(
        "User",
        uuid4(),
        1,
        now,
        now,
        None,
        {"email": "a@example.com", "department": "Studio", "active": False},
    )
    payload = record_payload(user)
    values = cast("dict[str, object]", payload["values"])
    assert payload["objectKey"] == "User"
    assert values["department"] == "Studio"
    assert values["active"] is False
    assert "password_hash" not in values


def test_arbitrary_system_kind_requires_registration() -> None:
    with pytest.raises(DefinitionError):
        SystemCatalogue().validate(parse_definition(_source()))
